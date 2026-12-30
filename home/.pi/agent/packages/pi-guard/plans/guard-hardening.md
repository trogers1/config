# Guard hardening plan

## Goal

Collect the gaps found while finishing Phase 2 of
[harness-agnostic-guard-server.md](harness-agnostic-guard-server.md), so each
can be decided and fixed on its own. Most were found by the two independent
reviews of the ripgrep search-exclusion fix (commit `1ad7917`, 2026-11-30); the
rest were recorded earlier in Phase 2. Every item predates that fix unless
noted.

This is a plan, not a description of current behavior. Nothing here is
authorized yet: each item needs Taylor's decision before a production change.
Each fix follows the usual rules: a failing behavioral test through the public
entry point first, mutation-checked, and two independent reviews.

## How to read an item

- **Leak** means a protected file is disclosed with no ask or deny.
- **After an ask** means the disclosure needs the user to approve a prompt that
  does not say what the approval gives up.
- **Over-deny** and **over-ask** mean Guard is stricter than it needs to be.

## Priority 1: leaks with no ask

### 1. `env rg` and `exec rg` get no exclusions

`env rg -l SECRET`, `exec rg -l SECRET`, `command exec rg …` and
`builtin exec rg …` are allowed and list every protected file, `**/.env*`
included. `isRipgrepCommand` (`modules/shell/classify.ts`,
`ripgrepArgumentOffset`) looks through `command` only. Most other wrappers
(`nice`, `timeout`, `xargs`, `nohup`, an absolute `/…/rg`) at least ask.

Proposed fix: have `ripgrepArgumentOffset` skip the same wrappers the Bash rule
matcher already looks through, so the call gets its exclusions. A wrapper Guard
cannot see through should keep asking.

### 2. `rg --pre` and `--hostname-bin` run arbitrary programs

`rg -l --pre=sh SECRET proj` runs `sh` on every searched file, and an `rg *`
allow permits it, including in `builtin:read-only`
(`modules/ruleSets.lib/shell.ts`). The rg option table marks these values as
plain values, which records today's behavior rather than fixing it.

Proposed fix: classify the values of `--pre` and `--hostname-bin` as commands
to run, which ask (or deny under read-only profiles), the same way other
command-running operands are judged.

### 3. A `cd` through `builtin` or `command` before a non-search read

Fixed for searches and for later relative operands in `1ad7917`
(`builtin cd ~/Code && cat proj/private/key.txt` now asks). Remaining in this
class:

- A `cd` that fails (to a missing directory or a file) still leaves later
  non-search operands judged under the directory Guard expected. Searches are
  already denied (`searchCwdReason`).
- `rg` inside a function body is analyzed where the function is defined, not
  where it is called (`f() { rg …; }; cd ~/Code && f` asks today, but other
  readers in a body are judged under the definition's cwd).

Proposed fix: treat a `cd` target that is not an existing directory as an
unknown cwd in `cdDestination`, and analyze function bodies under an unknown
cwd.

## Priority 2: disclosure after an approved ask

### 4. Search paths known only after shell expansion

`rg -l SECRET "$HOME/Code"`, `$PWD`, `` `echo dir` ``, `{a,b}` and `cd - && rg`
ask. If approved, the search runs with only the root-independent exclusions and
lists what an anchored deny protects. The ask does not say exclusions could not
be placed.

Options: deny these with guidance to spell the path out (as
`unclearOptionsEndReason` already does for an expansion before `--`), or keep
the ask and add that warning to its prompt. The same choice applies to a search
under an unknown cwd.

### 5. `RIPGREP_CONFIG_PATH` with a config that ends options

A config file containing `-e`, `SECRET`, `--` makes rg read every injected
`--iglob` as a path, so `RIPGREP_CONFIG_PATH=cfg rg -l dir` (or after
`export`) lists protected files once its ask is approved. A config with
`--iglob=*` is still beaten by the injected exclusions.

Proposed fix: inject `--no-config` into every rg call Guard rewrites, or deny
commands that set or export `RIPGREP_CONFIG_PATH`.

### 15. A leading assignment, or `env` with assignments or options, hides a command from Bash rules

Found 2026-12-01 while replacing the production-profile test fixture. With a
custom `exampleiac apply*` deny, `exampleiac apply` is denied, but
`X=1 exampleiac apply`, `env X=1 exampleiac apply` and `env -i exampleiac apply`
fall through to the catch-all ASK. Approving that ASK runs a command the
profile denies, so this fits "after an ask": a deny becomes an approvable ASK.
Bare `env` and `command` are looked through (`env exampleiac apply` is denied).
`nice`, `timeout 5` and `nohup` show the same deny-to-ASK escape, which item 1's
fix also depends on.

An allow anchored at the command name (`exampleiac *`) does not match a
prefixed command, but a leading-wildcard allow (`*exampleiac *`) still does,
because rules match the segment's written text.

`integrationTests/customProfileRules.test.ts` pins today's behavior: the
assignment and `env` assignment forms of the mutation command ASK, and the deny
rule does not win. Fixing this item changes them to DENY and must update that
test.

Proposed fix: match Bash rules against the command with leading assignments and
wrappers (`env` with its assignments and options, `nice`, `timeout`, `nohup`)
removed, as well as against the written text, keeping the most restrictive
result. This shares item 1's wrapper list and needs a decision on matching both
forms.

## Priority 3: accepted residuals to document or revisit

### 6. `--follow` through a link inside the searched tree

With `--follow`, a protected directory reached through a link inside the tree is
reported through the link's spelling, which no exclusion names. Already
recorded in the Phase 0 audit.

### 7. Parallel tool calls in one turn

Pi runs every call's `tool_call` gate before executing any of them
(`agent-loop.js`, `executeToolCallsParallel`). A grep tool call on a path that
does not exist yet is gated with only the root-independent exclusions (Pi
refuses a missing path, so the root is skipped), and a same-turn Bash `ln -s`
can create it before the grep runs. This is the same class as the accepted T8
ancestor-swap residual.

### 8. Case variants on a case-insensitive disk

`cat ~/code/proj/private/key.txt` passes a `~/Code/…` deny on APFS. Searches
are covered, since `--iglob` exclusions are case-insensitive, but the gate is
not.

Proposed fix: compare rule and request paths case-insensitively when the
filesystem holding them is case-insensitive, or canonicalize the request's
letter case through the filesystem before matching.

### 9. Pi's read tool tries spelling variants of a missing file

`resolveReadPath` falls back to macOS AM/PM, NFD and curly-quote variants of a
missing name. `resolveToolPath` mirrors Pi's path normalization but not these
fallbacks, so Guard can judge a different file from the one Pi reads when the
requested name does not exist.

Resolved 2026-12-24 with Pi 1.11: `resolveToolPaths`
(`modules/shell/toolPath.ts`) mirrors Pi's lookup, and Guard applies the
strictest decision over every existing entry it finds.

Accepted residual, the same class as T8: Guard checks the entries that exist
when it decides. A same-turn Bash call or another process can create a spelling
Pi tries earlier before Pi opens the file, and Pi then opens that one. Guard
cannot close this from outside Pi's open.

### 16. Quoting or escaping hides a flag from a flag-scoped rule

Found 2026-12-01 by the review of the fixture replacement. Rules match raw
command text by design. With an allow `bash ~/s/post.sh *` and an ask
`bash ~/s/post.sh *--post*`, `… --post` asks, but `… --po''st` and `… --p\ost`
are allowed by the broader rule. `… "$FLAG"` is denied. A profile that wants a
script never allowed outright has to scope the ASK to the whole command, not to
a flag. Decide whether to document this as an authoring rule or to match rules
against the shell-unquoted words as well.

## Priority 4: consistency and precision

### 10. Bash and path tools anchor relative rules differently

The Bash gate anchors relative rules at the session's cwd, but the read, grep,
find and ls gate anchors them at the startup directory. When the two differ, a
read tool call is allowed for a file Bash `cat` is denied (reproduced by both
reviewers with a `proj/private/**` rule). Search exclusions follow each gate.

Decision needed: one anchor for every tool, which one.

### 11. `/permissions explain` anchors Bash rules at the startup directory

`explainPermission` evaluates Bash with `startupCwd`, while the gate uses the
session's cwd. The search exclusions in the explain command already use the
session cwd. Proposed fix: pass the session cwd as explain's Bash anchor so
explain matches enforcement.

### 12. Grep's caller-glob check uses raw patterns

`isSafeSearchGlob` (`modules/shell/searchPolicy.ts`) compares and ranks raw,
unexpanded rule patterns, so a `~` or absolute rule is judged by its text.
Proposed fix: compare against the expanded patterns, and rank with the same
specificity the gate uses.

### 13. `--maxdepth` missing from the rg option table

rg 15 accepts `--maxdepth` as another spelling of `--max-depth`.
`rg -l --maxdepth 5 SECRET proj` is denied (fails closed) with a misleading
"search path does not exist" message. Add the alias.

### 14. Earlier Phase 2 follow-ups

- An explain test for the most restrictive segment.
- Restart guidance when an allow cannot be resolved.
- Tracking both candidate cwds after an ambiguous `cd` instead of asking.
- A quoted wildcard `cd` target is over-denied.
- Ranking by the matching pattern variant rather than the written one.
- `~name` in sandbox extra paths (`extraDenyReadPaths`) and in
  `PI_SUBAGENT_PERMISSIBLE_GLOBS` compiles to a relative path and protects
  nothing.
- The sandbox's `hasUnrepresentableProtectedPrecedence` compares raw patterns.
- A Bash `cp` source is never checked against `readPaths`.

### 17. Share shell-word interpretation without changing policy

**Complexity:** Medium. `modules/shell/parse.ts` and `modules/shell/pathPolicy.ts`
both decide whether shell syntax denotes a literal word. Keep item 14's quoted
`cd` behavior change separate from this refactor.

1. Pin current gate and explain decisions for bare, quoted and escaped wildcards,
   substitutions, and mixed quoting. For example, a bare `-scheme *` is not a
   literal, while a quoted destination containing `iPhone*` is; path policy may
   still ask on an escaped wildcard.
2. Extract the common syntax interpretation, leaving each caller's tolerance
   explicit. Keep argument checks on raw segments, not normalized commands.
3. Require unchanged decisions across the shell, date, Xcode and path suites.
   Revisit unifying the argument-policy schema names and validator registry only
   if a new policy exposes real drift; the current exhaustive map checks it.

## Suggested order

1. Items 1 and 2: small, high impact, no design choice beyond the fix.
2. Item 3's failed-`cd` part, which closes the last no-ask gap in `cd`
   tracking.
3. Decisions on items 4, 5, 10 and 15, then their fixes. Item 15 shares item
   1's wrapper list.
4. The rest as each becomes worth the change.
