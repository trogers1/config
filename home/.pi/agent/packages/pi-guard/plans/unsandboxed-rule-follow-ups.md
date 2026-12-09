# Unsandboxed rule follow-ups

## Goal

Record the gaps left after the `sandbox: "off"` trailing ` -- *` change and the
shared cwd tracker fixes (literal `~`, inherited `CDPATH`, `$'…'` escapes,
assignment-like `~`, brace expansion that unbash reads as text), so
each can be decided and fixed on its own. They came from the five review rounds
of that change; none blocked it.

This is a plan, not a description of current behavior. Nothing here is
authorized yet: each item needs Taylor's decision before a production change.
Each fix follows the usual rules: a failing behavioral test through the public
entry point first, mutation-checked, and two independent reviews.

Several items overlap `plans/guard-hardening.md`; fix them together with the
item named in each section rather than separately.

## Accepted limits of `sandbox: "off"`

These are trust assumptions, not parser bugs. Document or reduce them; a parser
change cannot close them.

### 1. The directory can change between the check and the launch

Guard resolves the `cd` target and the rule's `cwd` through links when it
decides, then Bash enters the directory when it runs. A directory or link that
an agent replaces in between sends the unsandboxed command somewhere the rule
never named. Closing it would need Guard to run the command in a directory it
opened itself (for example by file descriptor) rather than by path.

### 2. Bash's own environment can change what runs

Pi runs `bash -c` with the inherited environment. `BASH_ENV`, exported shell
functions (`BASH_FUNC_*`), and aliases enabled by that environment can replace
the command a rule names. Guard trusts the launcher's environment today.
Options: clear these variables for unsandboxed calls, or refuse to unsandbox
while any of them is set.

### 3. Repository files decide what an allowed command does

An allowed `npm run dashboard:e2e` runs whatever `package.json` and the runner
config say, and ` -- *` passes literal runner options through (for example a
config path). Any worktree an agent can edit under `~/Code/mcp/**` or
`~/Code/mcp-worktrees/**` can therefore run arbitrary code outside the sandbox.
The README already warns about this; the broad scope in `profiles.jsonc` is a
deliberate trade-off. Revisit it, and drop the `ADR479_TENANT_ORG_ACCESS` forms,
once ADR-479 merges.

## Shared cwd tracker gaps

Related: `guard-hardening.md` item 3 (a failed `cd` keeps the expected cwd),
item 4 (`cd -`, `{a,b}`) and item 14 (quoted wildcard and ambiguous `cd`
targets).

These affect ordinary `cwd` rules and relative path operands. The unsandboxed
shape rejects each one (sequencing, extra `cd` words, prefix assignments), so
none reaches `sandbox: "off"`. Two gaps that did reach it through the single
`cd` word, `cd x=~/..` and `cd {a,'b c'}`, are fixed in `isRunTimeCdTarget`.

### 4. `CDPATH` set inside the script is not tracked

`isCdpathTarget` (`modules/shell/pathPolicy.ts`) reads only the inherited
`CDPATH`. `export CDPATH=/x && cd sub && …` or `CDPATH=/x; cd sub` still credits
`<cwd>/sub`, and so does a prefix assignment on `cd` itself (`CDPATH=/x cd sub`).
Fix in the same tracker: treat any assignment or
`export`/`declare`/`readonly`/`typeset`/`local` of `CDPATH` as making later cwd
state unknown (`changesCwdUntracked` is the natural owner).

### 5. `cd -- -foo` credits home

`simpleStaticCdTarget` and `findCdTarget` skip every `-`-prefixed word,
including the target after `--`, and fall back to `~`. Bash enters `./-foo`.
Fix: after `--`, take the next word as the target.

### 6. `cd -;` overrides the unknown state with home

`applySimpleCdState` checks `cd.target === "-"`, but `simpleStaticCdTarget`
never returns `"-"`, so a statement-level `cd -; cmd` credits home. Fix: return
`undefined` for `-` in `simpleStaticCdTarget`.

### 7. Brace expansion with quoted whitespace in argv and path operands

unbash's brace scanner gives up on any whitespace, quoted or not, so
`{a,'b c'}` stays one literal word while Bash expands it. As a `cd` target this
is fixed (`isUnparsedBraceTarget`). Two places still read it as one word:

- **Off-rule argv.** `isLiteralWord` accepts `{a,'b c'}` with the value
  `{a,b c}`, so an off rule with a literal word `'{a,b c}'` would match a call
  Bash runs as `a 'b c'`. Niche, since it needs a rule with literal brace and
  comma text.
- **Path operands.** `cat {.env,'b c'}` is likely evaluated as one literal path
  while Bash reads `.env` (reasoned, not yet verified).

Fix: move `unquotedText` and `isUnparsedBraceTarget` into `parse.ts` next to
`hasUnquotedWildcard`, and reuse them in `isLiteralWord` and where path
operands are classified, each behind a failing test first. This belongs with
`guard-hardening.md` item 17.

## Smaller improvements

The word-predicate items here belong with `guard-hardening.md` item 17 (share
shell-word interpretation).

- **Name the reason in the ask.** A `cd` that leaves the cwd unknown because of a
  literal `~` or `CDPATH` says only that the path is dynamic. Name the cause so
  `cd sub` asking is explainable.
- **Parse off-rule patterns once.** `matchesUnsandboxedPattern` re-parses each
  pattern on every gate call; parse at load in `assertUnsandboxedBashRules` and
  keep the result with the rule.
- **Import message strings in tests.** `bashRuleScope.test.ts` inlines
  `"Runs outside the kernel sandbox"`, `"No command ran."` and `"Retry"`, and
  the loader errors from `assertUnsandboxedBashRules` (`without a cwd`, the
  wildcard message, `not one literal command`). Export them from `explain.ts`,
  `bashDecision.ts` and `policyHelpers.ts` and import them.
- **Pin unbash's `$'…'` decoding.** `ansiCEscapeUnbashKeepsRaw` assumes
  unbash 4.0.3 decodes `\n` and the rest of its set. The tests check only
  decisions, so an unbash upgrade that stopped decoding one would go unnoticed.
  Add a direct assertion on a decoded value, or recheck `readAnsiCQuoted` on
  every unbash upgrade.
- **Name the rule matcher's wildcard set.** `matchesCommandPattern`
  (`parse.ts`) treats only `*` and `?` as wildcards; `[` matches itself. The
  loader's `/[*?]/` in `assertUnsandboxedBashRules` and `/[?*]/` in
  `pathPolicy.ts` repeat that set. Share one named constant. Do not use
  `hasShellWildcard` there: it also matches `[` and would reject a valid
  quoted `'[x]'`.
- **Read `CDPATH` through `RuntimeInputs`.** `isCdpathTarget` reads
  `process.env.CDPATH` in core code, like the existing `homedir()` calls in
  `pathPolicy.ts` and `canonicalPath.ts`. Under a daemon
  (`harness-agnostic-guard-server.md`) the daemon's environment is not the Bash
  session's; pass both through `modules/runtimeInputs.ts`.
- **State the expected gate outcome per lookalike case** in the
  `bashRuleScope.test.ts` lookalike loop instead of branching on `gate?.block`.
- **Remove dead `cwdChange`.** `classify.ts` `topLevelCdTarget`/`cwdChange` has no
  readers and is a third cd interpretation without the tracker's refinements.
