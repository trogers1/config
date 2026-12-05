# Harness config: an ask floor for agent writes

## Goal

Make the built-in default profiles reliably ask before an agent changes
workspace harness configuration or shell startup files. Today's asks are
ordinary rules that can be outranked or bypassed. Stricter profiles must keep
their denies.

Shell startup files are in scope (Taylor, 2026-12-01). They run outside any
sandbox, in every new terminal and, in Codex, before `guard-exec` (P4), so
they are a stronger persistence route than harness config. Like harness
config they stay profile-dependent: the default profiles ask, stricter
built-ins deny, and a custom profile that does not compose the floor can
allow them, so a profile can be made to manage startup and config files.

This is a plan for later consideration, not a description of current
behavior. Taylor decided on 2026-11-11 to keep the current rules
best-effort for now.

## Current baseline

- P2 (decided 2026-11-11): agent writes to workspace harness config are
  profile-dependent, and the built-in default profiles ask. The files are
  `workspaceHarnessConfigFiles` in `modules/ruleSets.lib/paths.ts`:
  `.claude/settings.json`, `.claude/settings.local.json`, `.mcp.json` and
  `.codex/config.toml`.
- `ruleset:harness-config-ask` holds ordinary write rules that ask. They
  cover each file under any directory, and under each absolute subtree the
  default write paths allow, such as `/private/tmp/**`. Only
  `builtin:default` and `builtin:default-with-net` compose the rule set.
  Derived built-ins extend `baseProfile` and keep their own decisions:
  scribe-only and tests-only deny, and implementation-only denies under
  test directories.
- Pinned by `integrationTests/harnessConfigWrites.test.ts` and
  `integrationTests/tamper.test.ts`.
- P4 (decided 2026-11-11): agent writes to shell startup files are
  profile-dependent, and the built-in default profiles ask. No production
  rule names these files yet: the only list is `shellStartup` in
  `integrationTests/tamper.test.ts` (the zsh, bash and POSIX `sh` startup
  files in the home directory). The default asks only through its generic
  outside-workspace write ask (`../**` in `defaultWritePaths`), not a rule of
  their own. The floor moves that list into a production constant beside
  `workspaceHarnessConfigFiles`, and the tamper test imports it.

## Known gaps (accepted best-effort residuals)

Ordinary rules rank by specificity, so these are not asked. The kernel
sandbox is the boundary. Each gap is listed for harness config; where shell
startup files differ, the difference is noted.

- **A more specific allow wins.** A profile that extends the default and
  allows its workspace by absolute path (`/Users/x/ws/**`, 3 literal
  segments) outranks the 1- or 2-segment asks.
  - Startup files: wider. Their only ask is `../**`, so any home allow
    (`~/**`, `~/.*`, or an absolute home subtree) outranks it.
- **A session rooted at home (startup files only).** The workspace-relative
  asks do not cover `~`: a session whose root is the home directory decides
  `~/.zshrc` as the workspace file `.zshrc`, which the default `*` write
  allow permits. The same holds for any root that contains the file.
- **Directory operations.** `mv evil .claude`, `rm -rf .claude` and
  `cp -r evil/. .claude` name the directory, not the files.
  - Startup files have no directory of their own, so this gap does not
    apply; writing them through their parent is the parent-directory gap.
- **Links (narrowed 2026-11-12).** Every rule now also applies to the path
  a link reaches, so `alias -> .claude` asks (pinned). A link still
  escapes when a more specific allow covers its target, as for any other
  spelling.
- **Case variants.** `.Claude/Settings.json` on case-insensitive APFS
  writes the real file.
  - Startup files: holds too (`~/.ZSHRC`), but only matters once a rule of
    their own exists; today the `../**` ask catches every spelling.
- **Parent-directory operations.** `rm -rf .`, `mv . ../x`,
  `cp -r evil/. .`, archive extraction and `git checkout`, `stash` or
  `apply` write the files without naming them or their directory.
  - Startup files: the parent is the home directory, so these take an
    operation on `~` as a whole (`cp -r evil/. ~`, extraction into `~`, a
    dotfiles checkout in `~`). They are asked when `~` is outside the
    workspace (`../**`) and allowed when it is the session root.

## Proposed design: an ask floor

Both reviewers of 444d4cd backed this design.

1. **A floor, not a ranked rule.**
   - After the ordinary write decision, a matching floor pattern raises
     allow to ask.
   - It never lowers a deny, so no allow can outrank it and stricter
     profiles keep denying.
2. **Profile-dependent by composition.**
   - A new profile field (name to be decided) holds the floor patterns. It
     reuses the path-rule schema pieces (pattern and contexts) and is parsed
     through `parseOrThrow`, with no parallel validator.
   - `extendProfile` must merge the field explicitly, as it does
     `writePaths`.
   - A rule set carries the field, and only the default profiles compose
     it. A profile that extends `builtin:default` keeps it; one that
     extends `builtin:read-only` does not.
3. **What it matches.**
   - The four files, plus the exact `.claude` and `.codex` directories, not
     their subtrees (`.claude/skills/**` stays writable).
   - The shell startup files in the home directory (the production
     constant above), as `~/` patterns expanded with the home the policy
     loaded with, so a session rooted at `~` is covered too.
   - It checks both the spelling and the link-resolved path, through
     `canonicalPath`. Like the protected stage, a resolution error denies
     with guidance rather than passing.
   - Matching is case-insensitive for the floor only. On a case-sensitive
     filesystem the cost is an occasional extra ask.
4. **Where it applies.** Wherever a write is decided:
   - the write and edit tools (`extensions/guard.ts`, the main
     `evaluatePathByPattern` call);
   - Bash write operands only (`token.access !== "read"` in
     `modules/shell/pathPolicy.ts`), never reader, `ls` or
     uncertain-relative evaluations;
   - `explainComposedDecision`, which reports the floor as the deciding
     stage.

   It does not apply to the `PI_SUBAGENT_PERMISSIBLE_GLOBS` scope checks.
   Those checks are allow-or-block, so a floor there would turn an ask into
   a deny with a false "outside the globs" reason. The main decision that
   follows them already applies the floor.

5. **Transforms.**
   - `mapProfileRules` maps only `tools`, `readPaths` and `writePaths`, so
     it must be extended to cover the floor.
   - `transform:deny-asks` (worker) turns the floor's ask into a deny with
     `nonInteractiveGuidance`.
   - `allow-asks` and `ask-all` each need a deliberate choice. For example,
     should `allow-asks` lower the floor?

## Still out of scope with the floor

Parent-directory operations, extractors and Git checkouts stay residuals.
Only the kernel sandbox, or a harness-level check at launch, covers them.

## Acceptance tests

- Every built-in, at the gate:
  - the default profiles ask for each file and directory, and for each
    shell startup file;
  - scribe-only, tests-only and implementation-only still deny;
  - worker denies.
- A profile that extends the default with an absolute workspace allow
  still asks, and one that extends it with a broad home allow (`~/**`)
  still asks for each startup file.
- A session rooted at the home directory asks for each startup file.
- A custom profile that does not compose the floor can allow startup and
  harness config files.
- `mv <dir> .claude`, a link alias (`cfg -> .claude`) and a case variant
  ask.
- A `/private/tmp` workspace asks.
- Asserting the deciding stage or guidance through `/permissions` explain.
- Config profiles: extending `builtin:default` keeps the floor; extending
  `builtin:read-only` does not.
