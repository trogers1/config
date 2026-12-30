# pi-guard

**Requires Pi 0.99.1 or newer.** This is a breaking minimum: profile instructions
use structured prompt sections. Older hosts or missing structured prompt state
fail loudly; no legacy text-prompt fallback is supported.

Policy-driven guardrails, auto-pilot steering, permissions, and optional Bash
sandboxing for [Pi](https://pi.dev). It provides switchable profiles plus
customizable, layered composition of shipped profiles, rule sets, transforms,
and agent guidance.

## Install

> **Security:** pi-guard intercepts tool calls and can run a Bash sandbox. Review
> the source and choose a profile appropriate for the repositories it will use.

Pi installs packages directly; do **not** add this package to an application's
`dependencies`.

```bash
pi install npm:@trogers1/pi-guard
```

This adds the package to your global Pi settings. To install it only for the
current project, run `pi install -l npm:@trogers1/pi-guard` from that project. Pin a
release when repeatable upgrades matter:

```bash
pi install npm:@trogers1/pi-guard@0.1.0
```

Restart Pi after installing, then use `/profile-select` to inspect and select a
posture. The shipped `builtin:default` profile is selected when no custom
configuration chooses another profile. Your optional user configuration lives
at `~/.pi/agent/pi-guard/profiles.jsonc`; start with this minimal example:

```jsonc
{
  "defaultProfile": "my-project",
  "profiles": {
    "my-project": {
      "description": "Normal development with pi-guard's default posture.",
      "extends": ["builtin:default"],
    },
  },
}
```

For permission-aware delegation, install the companion package **after** this
one so its extension loads after pi-guard:

```bash
pi install npm:@trogers1/pi-guard-subagents
```

The companion remains useful by itself, but write scopes and inherited worker
profiles are enforced only when pi-guard is also loaded.

## Release (maintainers)

Both packages are independently published public npm packages. From a clean
checkout, run the full verification and inspect exactly what npm will ship:

```bash
cd home/.pi/agent/packages/pi-guard
npm ci
npm test
npm pack --dry-run

cd ../pi-guard-subagents
npm ci
npm test
npm pack --dry-run
```

Log in to npm as `trogers1`, bump the version in each package that changed
(which also updates its lockfile), then
publish pi-guard before the companion package:

```bash
cd home/.pi/agent/packages/pi-guard
npm version <new-version>
npm publish

cd ../pi-guard-subagents
npm version <new-version>
npm publish
```

Finally, install the published versions into a clean Pi profile with
`pi -e npm:@trogers1/pi-guard@<version>` (and the companion when applicable). Never run
`npm publish` until `npm pack --dry-run` contains only the runtime files listed
in each package manifest.

At runtime the extension loads the shipped profile registry, optionally composes the user JSONC config, selects a profile (subagent environment > explicit startup flag > directory binding > persisted session > configured default), then applies the policy to every tool call. Permissions are evaluated in this order:

```mermaid
flowchart LR
  Input[Tool call] --> Protected[Protected-path rules]
  Protected -->|deny| Block[deny with guidance]
  Protected -->|allow/no deny| Paths[readPaths/writePaths]
  Paths --> Commands[Bash or custom-tool rules]
  Commands --> Result[allow / ask / deny]
```

For each rule collection, matching rules are ranked by literal segments, then literal characters, then later composed position. Therefore a broad wildcard is a fallback and inheritance ordering matters only for equivalent specificity.

Built-in profile, rule-set, and transform names are reserved under the `builtin:`,
`ruleset:`, and `transform:` namespaces respectively and cannot be overridden by user configuration.

## The specificity metric

Rules resolve by specificity, not by declaration order.

1. Collect every rule whose pattern matches the input.
2. Choose the rule with the most literal (non-wildcard) segments.
3. If two rules have the same number of literal segments, choose the one with
   the most literal characters.
4. If both metrics tie, the rule that appears later in the composed rule list
   wins.

For Bash rules, command-pattern specificity decides first. Between rules whose
command patterns tie, one with a `cwd` beats one without, and a more specific
`cwd` beats a broader one, before order is consulted.

`*`, `**`, and `?` contribute nothing to specificity, so `*` is a true
fallback: it only decides when no other rule matches. Order matters only as a
final tiebreak, which makes composition order-insensitive for rules of
different specificity.

## Profile catalog

| Profile                       | Purpose                                                                                                     |
| ----------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `builtin:default`             | general-purpose main session: shell, git, package-manager, guard rule sets, and network-denied Bash sandbox |
| `builtin:default-with-net`    | default posture with unrestricted sandbox network access                                                    |
| `builtin:worker`              | default with `transform:deny-asks`; non-interactive subagents                                               |
| `builtin:read-only`           | inspection tools only; writes limited to tmp/handoff/progress                                               |
| `builtin:tests-only`          | default plus writes gated to test files                                                                     |
| `builtin:tests-hidden`        | default plus test files protected from read and write                                                       |
| `builtin:committer`           | default plus git-write rules (add/commit/rm/mv/reset/restore/checkout/rebase/cherry-pick/worktree)          |
| `builtin:reviewer`            | read-only plus test/build run rules                                                                         |
| `builtin:scribe-only`         | default plus writes gated to Markdown, docs/, and /tmp                                                      |
| `builtin:deps-mutator`        | default plus package-manager mutation allows                                                                |
| `builtin:no-shell`            | default path policy with all Bash commands denied                                                           |
| `builtin:implementation-only` | default plus test-file write denies                                                                         |
| `builtin:git-full`            | committer plus push/branch/tag/switch allows                                                                |

Dangerous or guardrail-loosening profiles are named to make their behavior
obvious (`deps-mutator`, `git-full`). Profiles may define optional `color`,
`emoji`, `directoryGlobs`, and `promptFile` metadata.

## Commands

- `/profile-select` opens a fuzzy-searchable profile picker. Type to search profile names and descriptions; use ↑/↓ and Return to select.
- `Alt+G` opens the same picker without leaving a draft prompt. `Ctrl+Shift+I` is its macOS-safe fallback; `Ctrl+G` remains Pi's external-editor shortcut, `Ctrl+Shift+G` navigates to the previous fullscreen transcript search result, and `Ctrl+Shift+P` cycles models.
- The remaining no-argument commands also have conflict-free `Ctrl+Shift` aliases: `A` `/profile-add`, `R` `/read-only`, `B` `/sandbox`, `N` `/sandbox-on`, `D` `/sandbox-off`, `X` `/sandbox-on-force`, `C` `/socrates`, and `Z` `/socrates-off`. `Ctrl+Shift+E` starts `/permissions explain ` in the editor so you can provide the required tool and input.
- `/profile-select <name>` switches to a profile.
- `/profile-warnings` shows detailed rule-precedence conflicts. pi-guard adds a one-time reminder when you start a new session with, activate, save, or externally reload a conflicted active profile; conflicts can be intentional composition.
- `/profile-add` creates a custom profile through one overview with eleven sections: General, Prompt, Composition, Transforms, Bash, Custom-tool rules, Read, Write, Protected, Sandbox, and Startup Directory globs. It validates the complete raw draft, reports typed errors on every affected section, and saves and activates the profile atomically. Sandbox capability expansion and automatic directory activation each require a second explicit confirmation.
- `/profile-edit` uses the same eleven-section wizard for the active user-owned profile. It edits the exact raw declaration without materializing inherited values, including full identity rename, Prompt inheritance/disable/file modes, ordered composition and transforms, Bash/custom/path rules, Sandbox, and startup globs. Renames update exact `defaultProfile` and custom `extends` references while preserving JSONC comments and declaration order.
- In `/profile-add` and `/profile-edit`, Escape is local Back and retains section changes; Ctrl+C aborts the complete command without writing. A successful explicit save activates the saved profile immediately unless `PI_SUBAGENT_PROFILE` is authoritative.
- For an ASK request, choose `No (default)`, `Allow once`, or `Save rule(s) to profile…` when the request is concrete and authorable. Inline ASK remains rule-only and never exposes Prompt, Composition, Transforms, Sandbox, or Directory management. A durable save updates only the active user-owned profile; built-in and composed profiles cannot create compatibility child profiles. Esc returns to retained rules; Ctrl+C returns locally to the permission picker. Selected rules are committed atomically before the request is checked again. A custom-tool ASK offers `Save rule(s) to profile…` only when the active profile is user-owned; `Allow once` and `No` are always available.
- `/read-only` switches to the `builtin:read-only` permissions profile.
- `/posture` opens the same fuzzy-searchable picker for this session's posture,
  marking the active one; `Ctrl+Shift+O` opens it without leaving a draft
  prompt. `/posture deny|allow|off` sets it directly (see
  [Session posture](#session-posture)).
- `/posture-audit [days]` reviews recorded permission decisions from the last
  14 days (at most 30) and offers to save rules from them (see
  [Decision log and posture audit](#decision-log-and-posture-audit)).
- `/sandbox` reports the active sandbox state, backend, network posture,
  writable roots, subagent scope, Bash-tool ownership, and translation coverage.
- `/permissions explain <tool> <input>` explains which rule decided access for
  the given tool and input. For example:
  - `/permissions explain bash git status`
  - `/permissions explain read docs/readme.md`
  - `/permissions explain edit src/example.ts`

The output shows the active profile, the composition chain, every matching rule
ranked by specificity, the winning rule, which tiebreak fired, and any
protected-layer override that short-circuited the ordinary rule. For Bash, the
explainer also reflects shell read-validation, ordinary path-rule denies/asks
for operands, and the most-restrictive decision across compound commands. It
does not reflect the `PI_SUBAGENT_PERMISSIBLE_GLOBS` subagent narrowing layer.

Profile changes are persisted in the Pi session. Human worker choices also use
worker-bound user state (see below). On resume without a startup override,
subagent launch selection and directory bindings still outrank an ordinary
saved session profile (see [Directory-selected profiles](#directory-selected-profiles)).

## Startup profile override

```sh
pi --guard-profile builtin:read-only
pi --guard-profile my-project "Inspect this repository and write a plan."
```

`--guard-profile <name>` is a dedicated string flag registered by this extension;
`pi --help` lists it when pi-guard is loaded. Names are exact, nonempty canonical
built-in names or custom profile names. The flag chooses the initial policy
before the first model tool call, including when the invocation explicitly
resumes an existing session. It does not add permissions to the named policy,
disable its sandbox, auto-approve ASK decisions, or inherit the launching
process's `PI_GUARD_ACTIVE_PROFILE`.

Startup precedence is:

1. Authoritative `PI_SUBAGENT_PROFILE` (with a validated human choice for that
   same worker restored only after launch validation).
2. Explicit `--guard-profile` for this process's initial startup.
3. Best directory binding for the immutable startup working directory.
4. Last persisted session profile.
5. Configured default (the shipped `builtin:default` when not customized).

Omitting the flag leaves automatic selection unchanged. When both the flag and
`PI_SUBAGENT_PROFILE` are present, they must name the same valid profile;
conflicts and unknown authoritative selections fail closed, not by falling
back to either requested policy. After valid startup, a human can explicitly
switch that worker through `/profile-select` or its keyboard picker; see
[Human worker profile choices](#human-worker-profile-choices).

For an ordinary top-level session the flag is **not a pin**: `/profile-select`
works normally afterward, and both the initial choice and later switches use
normal session persistence. It is not reapplied on `/reload`, `/new`, an
in-process resume, or fork. A later process resumed **without** the flag uses
the normal precedence: a directory binding can override the saved choice;
without a matching binding the last persisted choice is restored. Supplying
the flag again explicitly selects a new initial profile for that invocation.
Normal configuration-reload selection and persisted sandbox overrides are
unchanged.

Invalid startup selections keep the permissions extension registered and block
tools with the launch error; they cannot unload the guard or be repaired by
switching to a different policy. Correct the launch arguments and restart.
An unavailable/disabled extension leaves the flag unregistered: Pi rejects it
as an unknown option rather than starting an unguarded run.

### Launcher preflight (no agent process)

A launcher can validate a requested profile without loading extensions, starting
a model, reading credentials, or creating a Pi session:

```sh
node /path/to/pi-guard/guard-profile.mjs --profile my-project --cwd /path/to/project
node /path/to/pi-guard/guard-profile.mjs --help
```

Success writes one JSON line, `{"profile":"my-project"}`, and exits 0. Invalid
arguments, unreadable/invalid config, unknown profiles, authoritative subagent
conflicts, or unavailable Node/Pi loader integration fail on stderr and exit 1.
The runner uses the installed Pi peer's existing `jiti` loader; no separate
runtime or loader installation is needed. It is also exported as
`@trogers1/pi-guard/validate-startup`. The shared TypeScript API is
`validateStartupProfile({ profile, configPath?, subagentProfile? })` from
`@trogers1/pi-guard/startup`.

`--cwd` establishes the launch working directory before validation. Config
resolution is identical to the extension: trimmed `PI_GUARD_PROFILE_CONFIG`,
otherwise `~/.pi/agent/pi-guard/profiles.jsonc` (not `PI_CODING_AGENT_DIR`). An
initially missing optional config uses shipped profiles. Relative explicit
config paths resolve from `--cwd`; `PI_SUBAGENT_PROFILE` remains authoritative.
The API accepts explicit config/subagent inputs for embedding.

This read-only preflight validates policy availability, **not resource enablement**.
The launcher must separately verify that this package's guard extension is
configured and enabled for the destination, including package filters, project
trust, and disabling CLI options. It must reject unsupported/unavailable
integration rather than inject `-e`, ignore the request, or change profiles to
gain access. At launch, pass `--guard-profile NAME`; the extension revalidates
the current configuration. Preflight is not a lock or a promise that the config
cannot change before a staged command is executed.

## Sandbox execution

All shipped profiles enable the Bash sandbox. `builtin:default` denies network
access; choose `builtin:default-with-net` when Bash needs unrestricted network
access. `builtin:deps-mutator` and `builtin:git-full` also enable network access
for dependency and remote-Git workflows. The other shipped profiles deny it.

Sandboxing is configured per profile through the `sandbox` field. It adds an OS
boundary behind the normal permission gate: approved LLM Bash calls run through
the package-owned `bash` override, and its child process tree is contained.
User-authored `!`/`!!` commands use the same sandbox operations when this
package's `user_bash` handler runs. An earlier handler from another extension
can intercept user Bash first, so it cannot be an unconditional containment
claim.

macOS is the currently verified backend target and uses `sandbox-exec` through
`@anthropic-ai/sandbox-runtime`. A sandbox-enabled profile on an unavailable
platform/backend either blocks Bash (the default) or emits a warning and falls
back to local Bash when it explicitly sets `onUnavailable: "warn"`.

An LLM Bash call approved with an active sandbox is bound to that call's
command, working directory, policy revision, and sandbox specification. If those
change before execution, the call fails and must be re-evaluated; it cannot use
local fallback, including `onUnavailable: "warn"`. This does not remove explicit
warn fallback for requests evaluated while the backend was already unavailable,
and it does not relax dynamic-path or command-approval checks.

The sandbox applies only to Bash execution. Pi's in-process `read`, `find`,
`ls`, `write`, and `edit` tools, custom tools, and other extensions remain
outside this process boundary and continue through the ordinary permission
gate. Pi's in-process `grep` tool is blocked in every profile; search with
Bash `rg`, which receives the protected-path exclusions.

See [the sandbox guide](docs/sandbox.md) for configuration, `network` posture,
filesystem derivation, protected-path waivers, coverage reporting, lifecycle,
and operational limits.

## Tool selection

This package does not change Pi's active tool set. Pi's defaults remain in
place, so `read`, `bash`, `edit`, and `write` are active while the optional
`grep`, `find`, and `ls` tools remain inactive unless you enable them. Guard
blocks `grep` even when it is enabled.
Profile switches and configuration reloads preserve the current selection.

If an active read tool should not be usable, deny its paths in your custom
profile configuration. Context-scoped rules restrict a denial to one tool
without weakening the others:

```jsonc
{
  "profiles": {
    "custom-default": {
      "extends": ["builtin:default"],
      "readPaths": [
        {
          "pattern": "**",
          "decision": "deny",
          "contexts": ["find"],
          "guidance": "The find tool is disabled here; list files with ls instead.",
        },
      ],
    },
  },
}
```

## Rule sets

Shipped profiles are composed from reusable **rule sets** in
`modules/ruleSets.lib/`. Rule sets are partial policies: they add `tools`,
`readPaths`, `writePaths`, `protectedPathRules`, and (for shipped sets only)
audited runtime requirements, but no scalars (color/emoji/promptFile) and no
transforms.

Shipped rule sets are addressable from JSONC through the reserved `ruleset:`
namespace, interchangeably with profiles in `extends`:

```jsonc
{
  "profiles": {
    "custom": {
      "extends": [
        "builtin:read-only",
        "ruleset:typescript-node-test",
        "ruleset:rust-test",
        "ruleset:go-runtime-commands",
        "ruleset:shell-guards",
      ],
    },
  },
}
```

Shipped rule sets include:

- `ruleset:shell` — base shell command rules.
- `ruleset:git` — base git inspection rules.
- `ruleset:git-commit` — committer posture: add/commit/rm/mv/reset/restore/
  checkout/rebase/cherry-pick/worktree plus `/dev/null` writes.
- `ruleset:git-refs` — push/branch/tag/switch.
- `ruleset:packageManagers` — base package-manager posture: unknown commands
  ask, queries allow, publish/credentials deny.
- `ruleset:deps-mutations-guard` — deny install/add/update/remove families
  (the `builtin:default` posture).
- `ruleset:deps-mutations-allow` — allow install/add/update/remove families
  (the `builtin:deps-mutator` posture).
- `ruleset:shell-guards` — destructive shell guards (`find -delete`, `git
fsck --lost-found`, etc.).
- `ruleset:path-guards` — default read paths, write paths, and protected-path
  rules.
- `ruleset:read-only-shell` — inspection-only Bash posture with explicit
  mutation denies.
- `ruleset:read-only-path` — read-only path posture with writes limited to
  tmp/handoff/progress and the standard protected-path layer.
- `ruleset:typescript-node-test` — npm/pnpm/yarn test and run commands.
- `ruleset:rust-test` — cargo fmt/build/test/check/clippy commands plus audited
  registry/Git caches and exact cache lock/database files under `~/.cargo`.
  These runtime grants survive task write scopes; they do not grant writes to
  Cargo binaries, configuration, credentials, or `~/.rustup`.
  Workspace build artifacts such as `target/` still obey ordinary workspace
  permissions and each worker's declared write scope.
- `ruleset:rust-dep-management` — rustup update/toolchain/component/target
  mutations and runtime writes to `~/.rustup`, `~/.cargo/bin`, Cargo installation
  records, and caches. Selected by `builtin:deps-mutator`, not the default profile.
  Update/install commands require `rustup update --no-self-update [toolchain]`
  or `rustup toolchain install --no-self-update <toolchain>` so they cannot
  implicitly update rustup itself.
  Cargo install/add/remove commands use the existing dependency-mutation rules;
  Cargo configuration and credentials are not included in these writable roots.
- `ruleset:go-runtime-commands` — Go build/test commands plus the audited Go
  toolchain-cache runtime requirement.
- `ruleset:vitest` — supported Vitest/package test commands plus the internal,
  exact `node_modules/.vite-temp` runtime requirement required by Vitest/Vite.
- `ruleset:xcode-development` opts into Xcode build/test and common simulator
  lifecycle commands, plus narrow runtime directories and CoreSimulator IPC.
  `builtin:default` does not select it.
- `ruleset:maestro-deps` opts into sandbox writes only to `~/.maestro/deps` and
  `~/Library/Logs/maestro`, including per-run log directories, for native
  Maestro tests. `builtin:default` does not select it. This does not
  preauthorize Maestro commands or grant writes to other dependency or log
  directories. Dependencies may contain executable artifacts, so opt in only
  for trusted workflows. If either parent directory is missing, create it
  outside the sandbox first.

- `ruleset:docs-write` — writes gated to Markdown, docs/, and /tmp.
- `ruleset:test-write-protection` — test-file write denies.

When authoring a from-scratch profile, include `ruleset:shell-guards` so the
destructive shell guards stay in force. The two deps-mutations rule sets are
decision twins generated from one subcommand table.

### Xcode development (macOS, opt-in)

Compose `ruleset:xcode-development` with a sandbox-enabled base profile. This is
not a protected-directory waiver and does not disable the kernel sandbox.
The audited runtime requirement opens writes to `~/Library/Developer/CoreSimulator`,
`~/Library/Logs/CoreSimulator`, Xcode `DerivedData`, and the Xcode/Clang caches;
it also permits only `xcrun_db` and `xcrun_db-*` beneath the OS-validated user temp
root. Exact Mach lookup permissions are added for
`com.apple.CoreSimulator.CoreSimulatorService` and
`com.apple.CoreSimulator.simdiskimaged`. It does not open all of `~/Library`,
Keychains, provisioning profiles, or all Mach services. No Apple Events or
network relaxation is added by this ruleset. Runtime grants apply to all Bash
children of a profile that selects it, not exclusively to `xcrun`.

For a project-managed build or simulator cache, point the runner's cache-directory
option or environment variable at `~/Library/Caches/xcode-<project>` (for example,
`~/Library/Caches/xcode-writer-listener-e2e`) or a writable folder in the workspace.
The opt-in grant covers the prefixed directories and their contents, not the
whole cache directory. Guard does not rewrite commands or cache settings. When a
failed sandboxed Bash command reports `EPERM` or “Operation not permitted” and
mentions a non-prefixed cache path there, Guard adds this advice without changing
its exit status. The hint is heuristic; it is not proof of the cause of failure.

Preauthorized simulator verbs are `list`, `boot`, `bootstatus`, `shutdown`,
`install`, `launch`, and `terminate`. Erase/delete, uninstall, device creation,
cloning, runtime management and unknown verbs remain approval-gated under an
ordinary base profile. Stronger transforms or custom command rules can change
that gate.

Use action-first Xcode commands, such as
`xcodebuild test -workspace App.xcworkspace -scheme App`. Build/test actions and
metadata queries accept a conservative set of static options; mixed actions,
unknown/dynamic options, clean/archive/export, and provisioning options require
approval. An explicit `xcode-development` argument policy validates the parsed
command rather than relying on glob specificity to catch destructive flags.
Builds/tests run trusted project scripts, and installing/launching simulator apps
executes code through system services. Mach access delegates to services outside
the child sandbox: the command approval gate is not a kernel guarantee that
those services cannot mutate other simulator state. This is a capability/trust
expansion for development, not signing access or a sandbox around simulator apps.

`PI_GUARD_XCODE_ACCEPTANCE=1` enables the local Xcode acceptance test, using real
Pi guard wiring, SRT and Seatbelt: simulator discovery fails with a command allow
alone and succeeds with this ruleset; `xcodebuild -version` also succeeds without
sandbox cache errors. It requires macOS/Xcode and queries existing local-service
metadata. Builds, device boot/install/launch and destructive operations are only
permission-tested, not executed against operator state. A separate macOS test
uses a disposable home to verify cache creation, neighboring-cache denial, and
the post-failure hint through the real sandbox without launching Xcode. Other tests substitute a
recording backend solely to inspect the compiled grants; they do not establish
real Xcode compatibility. Xcode/signing workflows may need additional explicitly
reviewed permissions.

### Custom rule sets

`rulesets` declares user-owned partial policy fragments. They may contain
only `tools`, `readPaths`, `writePaths`, and `protectedPathRules`; they cannot
select directories, configure a sandbox, carry profile metadata, extend another
policy, or apply transforms. Runtime requirements are workflow-owned internal
metadata: raw profiles and custom rule sets cannot declare or select them.
Their map keys are unprefixed, nonempty names, and
profiles reference them through `customruleset:<name>`:

```jsonc
{
  "rulesets": {
    "infra-mutation-deny": {
      "tools": {
        "bash": [{ "pattern": "terraform apply*", "decision": "deny" }],
      },
    },
  },
  "profiles": {
    "safe-work": {
      "description": "Normal development with infrastructure mutation guards.",
      "extends": ["builtin:default", "customruleset:infra-mutation-deny"],
    },
  },
}
```

`ruleset:` remains exclusively for shipped rule sets. This prevents a local
configuration from shadowing a shipped rule set now or after a package upgrade.
Custom rule sets are partial and are not selectable profiles: the final profile
must still resolve to a complete policy.

## Multi-extends and transforms

A profile may declare `extends: string[]` and `transforms: string[]`.
`extends` folds left-to-right through `extendProfile`; the declaring profile's
own rules are applied last. This is concatenation, not intersection:
extending `builtin:read-only` then `builtin:default` re-opens Bash because the
default bash rules are appended after the read-only rules.

Transforms are applied once, after the full `extends` fold and in listed order,
but **before** the declaring profile's own rules. They normalize inherited
ordinary policy only: Bash, custom-tool, `readPaths`, and `writePaths` rules.
They never alter `protectedPathRules`; protected rules allow only `allow` or
`deny`, remain an independent first-stage safety layer, and continue to compose
through normal protected-rule specificity. Rules authored directly on the
profile are deliberate final overrides.

Shipped transforms:

- `transform:deny-asks` — every inherited ordinary `ask` becomes `deny`
  (non-interactive policy; what `builtin:worker` uses).
- `transform:allow-asks` — every inherited ordinary `ask` becomes `allow`
  (auto-approve; pair with containment).
- `transform:ask-all` — every inherited ordinary `allow` becomes `ask`
  (paranoid supervision; inherited denies unchanged).
- `transform:deny-all` — every inherited ordinary rule decision becomes
  `deny`.

```jsonc
{
  "profiles": {
    "worker-like": {
      "extends": ["builtin:default"],
      "transforms": ["transform:deny-asks"],
    },
  },
}
```

A profile's own `tools.bash`, `readPaths`, `writePaths`, and custom-tool rules
are composed after the transformed inherited ordinary policy. Its
`protectedPathRules` are appended to the unchanged inherited protected layer.
Local rules win equal-specificity ties; a local rule must be more specific to
outrank a more-specific inherited rule.

## Session posture

Transforms are composition tools: they decide allow and deny while profiles
compose. A **session posture** resolves whatever is still an ASK afterwards,
without changing anything composition decided:

- `deny` refuses every remaining ASK without prompting (autopilot). Denials
  include the ASK rule's guidance.
- `allow` approves every remaining ASK without prompting.
- `off` (or unset) prompts as usual.

Set it at launch with `PI_GUARD_POSTURE=deny|allow`, or during a session with
`/posture`; the status line shows an active posture. Subagent launchers
forward the current posture to the children they start. An invalid value
blocks every tool call until it is corrected, rather than leaving tools
unguarded.

Every permission prompt goes through one gate, which applies the posture
before any UI opens, and `/permissions explain` reports the same resolution.
Because a profile's own rules compose after its transforms, a profile's own
`ask` rule stays an ASK under `transform:deny-asks`, and the posture resolves
it; inherited asks were already decided by the transform.

## Decision log and posture audit

In a Pi session, the gate records every decision it makes on a remaining ASK
(the daemon keeps its own audit log instead): posture decisions, your answers to prompts (allow once, deny, a saved allow rule, a
saved deny rule), and denials in sessions without a UI. An answer that a profile or posture change
made stale is not recorded; the re-checked request is. Each record names the
session, its session file and turn, the tool call, the launching session for a
subagent child, the working, startup, and repository directories, the profile,
the posture, the request, the ASK rules' guidance, and the rule the prompt
would have offered to save.

> [!WARNING]
> Records hold requests exactly as made, with no redaction. A command or tool
> input that contained a secret keeps it in the log for up to 30 days.

Records live in `~/.pi/agent/pi-guard-decisions/`, one JSONL file per session
and day. The directory is mode 0700 and each file 0600; every directory from
the home directory down must be a real directory that is yours and not group-
or world-writable. Otherwise nothing is written: the decision still applies,
and a warning names the problem once per session. `/posture-audit` refuses to
read such a log, since its entries could have been planted. Each file is
opened without following symlinks and checked through that open descriptor;
a file with a second hard link is refused, so the log can never write to or
read another of your files. Default protected-path rules deny agents any
access to the directory, by its literal path (so the kernel sandbox denies it
to Bash subprocesses too) and by a `**/.pi/agent/pi-guard-decisions` glob.
Files older than 30 days are deleted at session start, and a session file
stops at 1 MiB with a `truncated` marker.

`PI_GUARD_DECISION_LOG_DIR` moves the log to another absolute directory. It
exists for tests only: that directory gets no protected-path rule, and the
subagent launcher removes the variable from every child.

`/posture-audit [days]` groups requests that would save the same rules to the
same profile and lists them, most frequent first, in the fuzzy picker:

- **reviewed**: you answered a prompt, and every answer agreed;
- **unreviewed**: only a posture or a missing UI decided;
- **conflicting**: some requests were allowed and others denied (a saved deny
  rule counts as denied).

Each group is re-checked against the current policy of the profile it was
recorded under, as this session would enforce it. Rows that no longer ask are
dropped, and a group with none left is counted as already resolved instead of
listed, so a rule you saved or edited since hides it.

For a group, `save rule` opens the usual ASK rule editor with the suggested
rows, where you choose allow or deny and add guidance; nothing is saved
without it. The rows open on allow only for a reviewed group you never
denied; otherwise they open on deny, since the requests came from the agent.
A saved row replaces only the ASK rule that matches it now, never one
recorded earlier, and a Bash row's pattern is always the recorded command
itself. Saving is offered only when the group's profile is the
active user-owned profile. `show requests` lists the latest requests with
their time, outcome, tool, profile, session (and launching session for a
subagent), and directories; `dismiss` hides the group from later audits.
Unreadable log lines are reported with their file and line.

## Protected-path rules

Protected paths are configured with `protectedPathRules: Rule[]`, where each
rule has `pattern` and `decision` (`allow` or `deny` only; `ask` is rejected).
They apply across contexts: `read`, `grep`, `find`, `ls`, `edit`, `write`, and
Bash path references. A deny short-circuits every stage.

Protected rules concatenate under `extends` like every other rule array. To
weaken an inherited deny, author a more-specific allow:

```jsonc
{
  "protectedPathRules": [
    { "pattern": "**/.env*", "decision": "deny" },
    { "pattern": ".env.template", "decision": "allow" },
  ],
}
```

Exact-pattern conflicts across layers are load errors. To redefine a protected
pattern wholesale, write a from-scratch profile that owns its list.

## Directory-selected profiles

`directoryGlobs` is optional declaration metadata on a custom profile. A glob
identifies a _project root_: if it matches an ancestor of Pi's startup working
directory (`startupCwd`), the profile applies to that root and every descendant.
Matching is lexical and does not inspect the filesystem.

Use an absolute path, `~/path`, or `~` for the home directory. `*` matches
within one directory name, while `**` matches complete directory levels.

```jsonc
{
  "$schema": "https://raw.githubusercontent.com/trogers1/config/main/home/.pi/agent/packages/pi-guard/schemas/profiles.schema.json",
  "defaultProfile": "client-work",
  "profiles": {
    // Use this profile anywhere below ~/Code/client.
    "client-work": {
      "description": "Client work profile for the client repository.",
      "extends": ["builtin:default"],
      "directoryGlobs": ["~/Code/client"],
    },
    // Select this profile for a project such as /work/acme/frontend.
    "frontend-work": {
      "description": "Frontend workspace profile.",
      "extends": ["builtin:default"],
      "directoryGlobs": ["/work/*/frontend"],
    },
    // Select this profile from any project below the home directory.
    "personal-work": {
      "description": "Personal projects profile.",
      "extends": ["builtin:default"],
      "directoryGlobs": ["~"],
    },
  },
}
```

A profile can contain up to 128 unique directory globs. Globs are lexical (they
do not require the directories to exist); avoid trailing slashes, `.` or `..`
segments, and shell-only syntax such as character classes or brace expansion.

For overlapping matches, selection ranks the longest literal character prefix,
then the depth of the matched root, then the latest profile declaration. Thus a
literal project binding outranks a broad wildcard; later declarations decide
only an otherwise equal match.

At startup or resume without an explicit startup override, selection priority
is: `PI_SUBAGENT_PROFILE`, then the best `directoryGlobs` match for `startupCwd`,
then the persisted session profile, then `defaultProfile`. A directory selection
therefore overrides a saved session choice. `--guard-profile` outranks these
automatic choices only for the process's initial startup; the subagent
environment remains authoritative (see [Startup profile override](#startup-profile-override)).

The package ships portable profiles only. Add custom profiles and directory
bindings in `~/.pi/agent/pi-guard/profiles.jsonc`. When this file does not
exist, pi-guard simply uses the shipped profiles and does not create a file. The
first successful `/profile-add` save creates it. Every custom profile requires a
nonempty `description`; the picker searches it as well as the profile name.

`extends` is optional. When supplied, it names a built-in profile by its
canonical name (for example `builtin:default`), a shipped rule set by its
`ruleset:` name, a custom rule set by its `customruleset:` name, or another
custom profile. Custom profile names are exact: `extends: ["default"]` resolves
only a custom profile literally named `default`; it does not fall back to
`builtin:default`. Without `extends`, the profile is fully custom and must
provide every required policy field. Omit `directoryGlobs` when no automatic
selection is wanted. A missing config file leaves the portable profiles active.
An existing invalid config file keeps the extension registered but blocks
permissions until the file is fixed. Once an existing source has been adopted,
its later deletion is also fail-closed; this differs from the initial optional
missing-file fallback to shipped profiles. Running instances detect source
revision changes before accepting picker/editor answers, discard stale UI
state, and re-evaluate the immutable request against the replacement policy.

Writes use cooperative locks, atomic replacement, and optimistic revisions:
a conflicting writer is never silently overwritten and must refresh/review its
draft before retrying. The emergency **Force write** lock action is destructive
and deliberately not serialization: a racing owner can release or replace the
lock while it is being removed. API consumers should use the named object
arguments of the current guard helpers; legacy positional and child-save
compatibility APIs are removed. TypeScript consumers should import the public
policy types from `@trogers1/pi-guard/config`.

`/profile-add` and `/profile-edit` share an overview-first wizard for General,
Prompt, Composition, Transforms, Bash, Custom-tool rules, Read, Write,
Protected, Sandbox, and Startup Directory globs. Custom-tool rules edit only
local non-Bash `tools` declarations; empty local arrays stay explicit and do
not suppress inherited rules. General edits the required name/description and optional emoji
and color. A rename atomically updates exact custom-profile `extends` references
and `defaultProfile` while retaining JSONC declaration order and comments. It
cannot rename a profile currently named by authoritative `PI_SUBAGENT_PROFILE`;
update the parent/launcher and restart that worker first.

Prompt omission inherits instructions, `null` disables inherited instructions,
and a string selects a file. User-authored paths must be absolute or begin with
`~/`. Existing targets must open as readable regular files, decode as strict
UTF-8, and be no larger than 256 KiB. A missing target may be created as an empty
file only during final commit when its parent exists. Runtime opens and checks
the same descriptor again on every agent start and fails closed if the target is
missing, non-regular, oversized, unreadable, or invalid UTF-8.

User-defined profile names must not start with `builtin:`, `ruleset:`,
`customruleset:`, or `transform:`. Defining a profile such as `builtin:default`
is invalid and blocks tool calls until the configuration is corrected. Use the
canonical built-in profile names, such as `builtin:worker` and
`builtin:read-only`.

## Subagent environment

The package consumes the environment variables exported by
`pi-guard-subagents`:

- `PI_SUBAGENT_PROFILE` selects the initial profile and overrides directory and
  ordinary persisted profile selection in a resumed worker session, unless that
  same worker has an explicit human choice recorded below. Use canonical built-in
  or custom profile names such as `builtin:worker` or `client-work`; an unknown
  or unnamespaced old name like `worker` fails startup with the list of available
  profiles rather than silently granting the default policy.
- `PI_SUBAGENT_PERMISSIBLE_GLOBS` is a comma-separated list of paths or glob
  patterns relative to Pi's startup directory. When present, `edit`, `write`,
  Bash path references, and Bash output redirections are denied outside the
  declared scopes. Plain paths include their descendants; for example, `src`
  permits both `src` and `src/**`.

The permissible-scope layer only narrows the selected profile, so
protected-path and command restrictions still apply inside an allowed scope.
For sandboxed Bash, the same scopes also narrow kernel writable roots, covering
implicit child-process writes that do not appear as command operands. Audited
runtime requirements selected by shipped rule sets (such as Go's toolchain
caches and Vitest/Vite's exact `node_modules/.vite-temp` directory), plus
pi-guard's private TMPDIR, remain available as operational roots; they do not
expand workspace access. Pi's dedicated read tools retain the profile's normal
read access.

### Human worker profile choices

A human-invoked `/profile-select <name>`, `/profile-select` picker, or keyboard
profile picker may override a worker's launch profile. These are Pi commands
and shortcuts, **not model-callable tools**; UI availability alone does not
turn an agent tool call or a permission dialog into a profile selection.
Worker selection requires a UI and a nonempty, valid `PI_SUBAGENT_SESSION_ID`.
Other commands and profile-authoring saves do not acquire this override authority.

The choice is stored atomically in an owner-only per-worker JSON file under
`~/.pi/agent/pi-guard-worker-profiles/`. It is schema-validated and bound to the
stable worker ID, original `PI_SUBAGENT_PROFILE`, exact permissible-scope value,
and startup directory. The same worker keeps its choice through configuration
refreshes, `/reload`, in-process session changes, parent-driven restarts,
resume, and re-review. Sibling/fresh worker IDs and parent defaults are unaffected.
A mismatched binding, invalid state file, or removed selected profile fails
closed. Ordinary Pi session profile entries cannot override a worker launch.
No legacy state migration is performed.

Launch validation still runs first: invalid launch profiles and conflicting
`--guard-profile` / `PI_SUBAGENT_PROFILE` values cannot be repaired by a saved
human choice. New workers without a choice still start with their launcher
profile. Choosing the launch profile again explicitly records that choice.
`PI_SUBAGENT_PERMISSIBLE_GLOBS` is captured at launch and continues to narrow
every selected profile; human selection does not widen it or rewrite the loadout.

This private user-state location is intentionally outside normal task scopes;
existing path gating and Bash sandboxing protect it in scoped workflows. It is
not a new universal tamper-proof boundary: do not grant workers write access to
this state directory or broad home-directory access. An explicitly unsandboxed
Bash process (`sandbox: false`, `/sandbox-off`, or an allowed unavailable-backend
fallback) or arbitrary custom tools can access files outside the analyzable
path gate. Unix owner-only permissions do not isolate another process running
as the same user. Those configurations must be trusted accordingly.

Profile status metadata is configured per profile:

```jsonc
"socrates": {
  "color": "cyan",
  "emoji": "🧠"
}
```

Supported colors: `black`, `red`, `green`, `yellow`, `orange`, `blue`, `magenta`,
`cyan`, `white`.

## Policy model

Profiles have one command-rule map, two ordered path-rule arrays, and an
optional protected-path-rule array. Resolution is specificity-first; order only
breaks ties.

- `tools.bash` patterns match normalized shell command segments.
- A Bash rule can set `cwd`, a path pattern with path-rule syntax, to apply
  only where the command runs in a matching directory. The directory comes from
  the session's directory and the command's static `cd`s, resolved through
  links. Where Guard cannot determine it (for example `cd "$DIR"`, a quoted or
  escaped `~` that Bash leaves literal, an assignment-like target such as
  `cd x=~/..`, a brace expansion with quoted whitespace such as
  `cd {a,'b c'}`, or a bare relative target such as `cd sub` while the
  inherited `CDPATH` is set), a `cwd` rule can still deny or ask, but never
  allows.
- A Bash rule can set `sandbox: "off"` to run its command outside the kernel
  sandbox, for tools the sandbox cannot support, such as `hdiutil` or GUI test
  runners. It requires a `cwd` and an exact pattern that names a command, with
  no `*` or `?` except a final ` -- *` for arguments after the program's own
  options (`npm run e2e -- *`; the tail cannot reach npm's options, and the
  bare command needs its own rule). The rule is compared with the parsed
  call word by word: its assignments and words up to `--` must match
  exactly, and the tail accepts any further literal words. It takes effect
  only for a cleanly parsed call that is one literal command, optionally
  after a single `cd <dir> &&` whose directory Guard can determine: no
  redirects at any level (including on `cd` or a group), no expansions,
  globs, `~` or `$'…'` escapes, no `env`/`exec`/`xargs`-style wrappers, no
  groups, subshells, pipes, background jobs, or `;` sequencing. It is
  rechecked at execution, never applies to a subagent with a write scope,
  and labels the command's output. It removes the kernel boundary for that
  command and anything it runs, including scripts and build files in the
  repository, so scope it to trusted, exact commands. If a
  call mixes a matching command with other commands that require sandboxing,
  Guard blocks the whole call and shows how to retry the command separately.
- Other `tools.<name>` entries configure custom tools by matching glob patterns
  against named input properties. The built-in path tools cannot be configured
  here; they use the path arrays below.
- `readPaths` applies to dedicated inspection tools and proven Bash reader
  operands: supported `cat`, `head`, `tail`, `nl`, `wc`, and `file` forms use
  the `read` context; `ls` and proven `find` forms use their named contexts.
  `cd` targets use `ls`, with later operands resolved against the tracked directory.
  Enable optional discovery tools in the agent's tool allowlist; this package
  does not activate them automatically.
- `writePaths` applies to `edit`, `write`, Bash output operands and redirections,
  and write-capable or unproven Bash operands. Unknown options and dynamic paths
  remain conservative; not every shell reader (for example `rg`) is promoted.
- A path rule can set `contexts` to restrict itself to particular consumers.
  Valid read contexts are `read`, `grep`, `find`, and `ls`; valid write
  contexts are `edit`, `write`, and `bash`. A rule without `contexts` applies to
  every consumer of its array.
- Absolute path patterns such as `/tmp/**` match absolute paths; other patterns
  match paths relative to Pi's startup directory.
- Outside paths appear as `../...`, so `../**` gates external access.
- `*` is the default rule for a path array.
- Rules can include multiline `guidance`. It is returned in the blocked tool
  result whenever a rule resolves to deny, whether authored as deny or
  converted by `transform:deny-asks` or `transform:deny-all`, and for ASK
  rules refused by a deny session posture, so Pi gives the model steering
  without another prompt. Put suggested commands under a
  `Suggested alternatives:` heading in that guidance when useful. Identical
  guidance blocks are shown once; suggestions shared by different guidance
  are not merged.
- `alternatives` has been removed. A rule that still contains it is rejected
  as invalid and permissions fail closed, with an error such as
  `schema validation failed at /profiles/<name>/tools/bash/0/alternatives`;
  there is no compatibility parser. To migrate, keep the existing `guidance`
  and append a blank line, `Suggested alternatives:`, and one `- ` bullet per
  alternative in its original order. An empty array adds nothing.

### Installed instruction resources

Default-derived and read-only profiles permit dedicated `read`, `ls`, and
`find` access at these exact user resource roots and their descendants:

- `~/.pi` (including Pi instructions, configuration, packages, and sessions)
- `~/.agents/skills`
- `~/.agents/snippets`
- `<Pi agent directory>/skills`, honoring `PI_CODING_AGENT_DIR`

Generated resource grants use literal subtree matching, so `*` and `?` in a
filesystem name cannot authorize matching siblings. Read rules may declare
`pathMatch: "literal"` for one exact path or `pathMatch: "subtree"` for a path
and its descendants. Both treat the entire `pattern` value literally and
resolve relative paths from the startup directory. Omitting `pathMatch`
preserves the existing glob semantics; no new glob escaping syntax is added.

At process startup, the policy also resolves existing root symlinks and
immediate installed entry symlinks into precise target rules. A linked skill
or snippet does not authorize its parent checkout. Missing optional roots are
allowed to remain absent; dangling installed links and non-directory roots
fail loudly. Restart after changing the installation to refresh target rules.
Other configured resource locations need explicit profile rules; lookalike
`.agents` or `.pi/agent/skills` directories elsewhere are not trusted exceptions.

Protected-path rules still apply. Pi credentials remain denied at both the
home and configured agent directory, including resolved symlink targets. These
absolute protected paths also prevent indirect reads by sandboxed commands when
the sandbox is enabled; the portable `**/.pi/agent/auth.json` rule additionally
protects conventionally located copies at the tool gate.

These exceptions do not grant content search (`grep`), script execution, Bash
access, or writes. They do not grant recursive discovery of `~/.agents` itself.
Protected-path denies still apply. Outside-workspace discovery otherwise uses
the same ask/deny boundary as the other dedicated read tools.

A delegated `writes` scope continues to narrow mutations and Bash filesystem
operands, not dedicated reads. Use dedicated tools for repository inspection
and instruction discovery: adding an instruction root to `writes` unnecessarily
grants mutation authority and is not the remedy for a discovery denial.

### Authoring matcher syntax

These syntaxes differ; do not copy Bash wildcard expectations into path rules.
Sandbox path arrays are sandbox-runtime paths, **not** either policy matcher.

| Field                | What it matches                                                          | Examples                                               | Wildcards                                                                                       |
| -------------------- | ------------------------------------------------------------------------ | ------------------------------------------------------ | ----------------------------------------------------------------------------------------------- |
| `tools.bash`         | normalized Bash command segments                                         | `git status`, `npm test *`                             | `*` matches any characters, including spaces and `/`; `?` matches one non-whitespace character. |
| `readPaths`          | `read`, `grep`, `find`, and `ls` paths, startup-relative unless absolute | `docs/**/*.md`                                         | `*` stays in one path segment; `**` matches directories.                                        |
| `writePaths`         | `edit`/`write` and analyzable Bash filesystem references/context         | `src/**/*.ts`                                          | `*` stays in one path segment; `**` matches directories.                                        |
| `protectedPathRules` | cross-cutting read/write safeguards                                      | `**/.env*`, `.env.template`                            | Uses the path-rule syntax above; an allow only exempts a broader protected deny.                |
| `directoryGlobs`     | ancestors/project roots of the immutable startup CWD                     | `~/Code/client`, `/work/*/frontend`, `/srv/**/service` | `*` stays in one segment; `**` is a complete directory segment.                                 |

For example:

```ts
{
  pattern: "npx vitest *",
  decision: "deny",
  guidance:
    "Use the repository's configured test script instead.\n\nSuggested alternatives:\n- npm test -- <requested test filters>",
}
```

Because matching is specificity-first, steering comes only from the rule that
made the final deny decision. For compound bash commands, steering from each
denied segment is combined and deduplicated.

### Custom tools

Any tool name other than `bash` and the reserved path tools (`read`, `grep`,
`find`, `ls`, `edit`, and `write`) can have profile rules. A custom rule's
optional `match` object maps dot-separated input property paths to glob
patterns. Every property matcher must match; a rule without `match` is a
catch-all. Values are matched as strings, while non-string values use their JSON
representation. Matching rules resolve by specificity, with later rules breaking
ties. A custom tool with no matching rule, including one with no rules at
all, is an implicit `ask`: the profile's transforms resolve it to allow, deny,
or a prompt, and the prompt shows the request one argument per line.

A custom tool's arguments are only data unless the profile annotates them.
`toolPathArguments` maps a tool name to the argument keys that hold paths,
each as `readPath` or `writePath`:

```jsonc
"toolPathArguments": { "deploy": { "manifest": "readPath", "log": "writePath" } }
```

Annotated values (a string, or an array of strings) are decided as every path
the tool could open: the path as given, the path without a leading `@` and with
plain spaces (Pi asked custom tools to read it so before 1.11), and any existing
file Pi's own lookup finds for either (below). A name that really starts with
`@` is therefore also held to the rules of the name after it. Each is decided
by `readPaths` (context `read`) or `writePaths` (context `write`) and the
protected-path rules, links included; any path deny denies the call, and a path
ASK adds the path to the prompt, where `Save rule(s) to profile…` is not
offered because a custom-tool rule cannot satisfy it. A value that is not a path
string denies the call, except `null` at the annotated key itself (below). Argument keys are property paths, dotted as in
custom-tool `match` (`"options.path"` names `options.path`, and `"files.0"`
the first element of `files`); a string, or an array without that index,
where a dotted key needs to go further is not a path. A subagent's
`PI_SUBAGENT_PERMISSIBLE_GLOBS` bounds `writePath` values as it bounds `edit`
and `write`. Annotations are best-effort: they check only the paths a call
passes. An annotated argument the call omits or passes as `null` means the
tool's own default, so no path rule checks it, and the prompt and
`/permissions explain` name it. Where a tool's defaults matter, give the tool
itself a custom-tool `ask` or `deny` rule; containing the tool's process under
`guard run` is planned (Phase 5). Annotations compose through `extends` per
argument, and the reserved tools cannot be annotated.
The prompt for a tool without annotations states that it has no path
protection.

Inline ASK, `/profile-add`, and `/profile-edit` share one rule editor for
Bash, path, and custom-tool rules. It adds and removes rules and ANDed clauses
(`Ctrl+N`, `Ctrl+A`, `Ctrl+D`, `Ctrl+Shift+D`), moves between rules with
`Ctrl+↑/↓` and between clauses with `Ctrl+←/→`, cycles the decision with `Tab`,
moves between fields with `Ctrl+K`, and edits multiline `guidance` (`Ctrl+J`
or a pasted newline; `Shift+Enter` and `Ctrl+Enter` work where the terminal
reports extended keys). These editor keys take precedence inside a field, so
`Ctrl+A`, `Ctrl+K`, and `Ctrl+D` do not perform their usual line-editing
actions there. `Ctrl+Shift+R` resets the current invocation and profile
authoring adds `Ctrl+Shift+X` Clear. Matchers are plain globs; there are no URL
presets or typed matchers. Request and rule text is shown with control,
bidi, and invisible characters escaped. Bash and path rules saved from an
inline ASK keep their guidance whether they allow or deny.

Choosing `Save rule(s) to profile…` on a custom-tool ASK opens that editor
with the invoked tool locked and one rule prefilled with a clause per scalar
request value, nested values addressed with dot paths. A prefilled value
containing `*`, `?`, or a backslash is a raw glob and the editor warns that it
may match more than that value. The editor also warns about request paths no
clause can represent (keys containing `.` or empty keys, empty or non-plain
containers, values with no matchable form), since the saved rule leaves them
unconstrained. A request with no scalar values prefills nothing; a deliberately added rule with no clauses matches every call to the
tool and needs a second confirmation before it is saved. Saving appends the
rules to the active user-owned profile in one revision-checked write, then
checks the original request again. Saving is not approval: a more specific deny
or ASK still applies, and a concurrent profile change discards the save.

Every shipped profile includes `ruleset:codemode`, which allows the outer
`codemode` call (each tool its script runs is still authorized on its own), and
`ruleset:subagents`, which allows `subagent`, `subagent_message`, and
`ask_question`. To deny all three, compose `ruleset:subagents-off` after every
shipped profile, including shipped profiles reached through another profile:
like every inherited rule, a later shipped profile's copy of the allows wins
the tie and re-enables them.

```jsonc
"tools": {
  "deploy": [
    { "decision": "ask" },
    {
      "decision": "deny",
      "match": {
        "environment": "production",
        "metadata.team": "platform-*"
      },
      "guidance": "Production deployments require explicit approval."
    },
    {
      "decision": "allow",
      "match": { "environment": "staging" }
    }
  ]
}
```

Built-in path tool names are rejected under `tools` so stale per-tool path
configuration cannot silently bypass `readPaths` or `writePaths`.

Bash syntax is parsed with `unbash`; that proves the shell structure and token
boundaries, not the executable semantics of every word. Limited command
adapters add command-specific meaning for a small shipped surface, mainly
ripgrep/readers, package managers, and Git, so only clearly understood operands
can be treated less conservatively: ripgrep patterns, Git revisions, and package
manager script names after `run`/`run-script` are proven non-paths, while
package manager directory options such as `--prefix` stay gated paths. All Bash
filesystem operands except `cd` targets, including input and output redirections,
use `writePaths` and the `bash` context. Parser errors and semantic uncertainty
ask interactively and block non-interactively. This intentionally avoids
guessing whether an arbitrary command, script, argument, or substitution will
mutate a path. Bash command rules remain a separate layer: they decide whether
the operation itself is allowed, while `writePaths` decides where an allowed
command may access the filesystem. Profile and rule-set bash rules resolve
specificity-first; order only breaks specificity ties. Profiles can deny shell
readers such as `grep` with guidance toward Pi's dedicated read tools when they
want broader read access than Bash access.

For example, this permits dedicated edits throughout `src`, while allowing Bash
only in `src/generated`:

```jsonc
"writePaths": [
  { "pattern": "src/**", "decision": "allow", "contexts": ["edit", "write"] },
  { "pattern": "src/generated/**", "decision": "allow", "contexts": ["bash"] }
]
```

The built-in test-focused profiles recognize conventional `test`, `tests`,
`__tests__`, and `integrationTests` directories, plus `*.test.*`, `*.spec.*`,
`*_test.*`, and `*.cy.*` file names. `builtin:tests-hidden` denies both
dedicated reads and mutations for these paths. Its test-path protected rules
are deliberately kernel-unenforced, however, so a sandboxed test runner can
load and execute the tests; the agent-facing permission gate remains in force.
`builtin:tests-only` retains the
default read policy and limits dedicated edits/writes and analyzable Bash
filesystem references to those test paths and `/tmp` scratch output; its Bash
denial guidance steers inspection to the dedicated `read`, `find`, and `ls`
tools, and content searches to Bash `rg`.

Bash output redirection targets use the same `writePaths` rules and `bash`
context as every other Bash path. Absolute and relative targets use the same
matching rules as `edit` and `write`; context-specific rules may still
distinguish dedicated mutations from Bash access.

The standard profiles configure `.env*` files and directories as protected and
`.env.template` as an explicit exception. Search safeguards are derived from the
active profile rather than hard-coded to `.env`: Bash `rg`/`ripgrep` receives
one `--iglob` exclusion per protected pattern, placed after the caller's own globs and before any `--` that ends rg's options (`--iglob` exclusions also
override a caller's `--iglob` and hide other letter cases). ripgrep matches a
glob against each file's path as it reports it, so a `**/…` pattern is passed as
written and an absolute, `~` or relative pattern is re-spelled under each search
root, from the cwd the command's `cd`s lead to (for example, a `~/Code/secret/**`
rule becomes `secret/**` for `cd ~/Code && rg key`). Guard reads rg's options as
rg 15 does to tell search paths from patterns and option values, and escapes
glob characters in path text. Relative rules are anchored at the session's cwd,
where the gate anchors them for Bash. A search whose cwd Guard cannot determine
asks (after `pushd`, `popd` or `builtin cd`, for example). A search is denied with guidance when one of its
paths does not exist yet (it may be created earlier in the same command), when
a preceding `cd` would fail, when a path is spelled with `.`, `..` or repeated
`/` segments, or when an expansion before `--` hides where rg's options end.
Pi's built-in `grep` tool is blocked in every profile: it runs in-process,
outside the sandbox, and accepts only one glob, which would replace these
exclusions. Its denial points to Bash `rg` instead. For example,
`rg --glob '**/*.ts' 'PATTERN' .` retains the caller's TypeScript filter and
receives protected exclusions afterward, so those exclusions cannot be
re-included. Exceptions are not injected as positive globs — ripgrep treats any
positive glob as a whitelist for implicit searches, which would hide every
non-exception file — and they remain reachable because ripgrep searches
explicitly named paths regardless of globs. Raw `grep` and `git grep` are
denied because their recursive behavior cannot be safely rewritten across
supported platforms.

In non-interactive contexts where confirmation is unavailable, `ask` decisions
are blocked by default.

Guard decides the path a Pi tool opens. A path is read as given: only `~` and
`~/` are expanded and a `file://` URL is read as its path, so a leading `@` and
Unicode spaces are part of the name. When no entry has that name, every tool
except `write` also tries the spellings macOS uses (a curly apostrophe, a narrow
no-break space before AM/PM, decomposed accents) and plain spaces for Unicode
ones. Guard makes the same lookup. Pi repeats it when the tool runs, and a
sibling call may have deleted the first entry by then, so when several spellings
name different existing entries the strictest decision over all of them applies:
a protected lookalike blocks its allowed twin, even by its exact name. An ASK
for several of them lists each and offers no `Save rule(s) to profile…`, and the
built-in `grep`, whose one exclusion glob fits one root, is refused when the
profile has a protected-path deny rule. An entry created or replaced between the
check and the open is still not caught.

## Protected shell reads

Bash protects `.env*` basename and glob expressions as well as paths with a
slash. This includes forms such as `cat .env`, `head .env.local`, and
`sed -n '1,20p' **/.env*`; a direct `.env.template` path is the sole intended
exception.

Supported shell readers are allowed only when their adapters can identify their
filesystem operands. Static operands are evaluated against `writePaths` using
the Bash context. Ambiguous or dynamic filesystem operands require confirmation
when an interactive UI is available and are blocked non-interactively.
Pipelines (`|` and `|&`) may feed supported readers through stdin; every command,
explicit filesystem operand, and redirection still receives its normal policy
checks. Separately, unsupported reader compositions—such as unbounded globs,
substitutions, loops, `xargs`, `eval`, and shell-interpreter `-c` forms—may be
rejected directly when they cannot be analyzed safely. Use Pi's dedicated
`read` or `find` tools, or Bash `rg` for content searches, when broader read
behavior is needed.

These checks are guardrails against accidental exposure, not a kernel-complete
filesystem boundary for arbitrary process execution. Keep secrets unavailable to
the agent process with filesystem permissions, environment isolation, or
sandboxing when strict isolation is required.
