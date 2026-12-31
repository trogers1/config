# Harness-agnostic Guard daemon: regression-safe extraction and enforced isolation

## Status and intent

Approved plan. Phases 0–3 are complete. Phase 4 (cooperative daemon) is in
progress: the daemon runs in dev mode and decides calls, but no harness uses
it yet and nothing installs or starts it (M1–M5 and M7 are built; M6 and
M8–M10 are not started; see its build plan). Decisions D1–D23 in the
[register](#decision-register) were made on 2026-11-06 and P1–P8 on
2026-11-09, and the [phases](#phases)
are written against those decisions. This document records requirements and
phased work, not a claim that the proposed security boundaries already exist.
Probe results in Phase 1 can still reopen a decision; record any change in the
register first.

Turn the core of pi-guard into a continuously running, harness-independent local
service. Pi, Claude Code, and Codex call it through thin adapters. The service owns
policy authority; harness activity can raise ASK requests, but only a separate
trusted user interface can approve them or change policy.

A successful refactor preserves observable policy behavior while moving authority
out of harness processes. Passing tests provides regression evidence, not a proof
that every possible bypass has been eliminated.

Phase work so far (statically re-verified against `main` at `f0a2970`):

- [Phase 0 — test-design audit and coverage matrix](harness-agnostic-guard-server/phase-0-test-audit.md)
- [Phase 1 — Pi adapter capabilities, harness coupling, and storage](harness-agnostic-guard-server/phase-1-pi-and-storage.md)
- [Phase 1 — threat model, approval UI, and macOS deployment options](harness-agnostic-guard-server/phase-1-threat-model-ui-deployment.md)
- Harness probes in `harness-agnostic-guard-server/probes/`, with raw results,
  per-adapter host-contract baselines (`expected.json`), and summaries in
  `probes/results/` (Phase 1 run, 2026-11-06).

Decisions are collected in the [decision register](#decision-register).

## Agreed scope

- macOS first; local CLI and local coding-app sessions only.
- Support Pi, Claude Code (including Claude Code in the Claude Desktop app), and
  Codex CLI/app, subject to version-specific feasibility verification.
- Ordinary Claude/ChatGPT chat modes, cloud coding sessions, remote development
  hosts, Linux, and Windows are outside v1.
- Policy checks **and verified OS-level containment** are release requirements.
  Hooks alone do not establish containment.
- Unintentional Guard policy changes are prevented. Harness clients cannot
  authorize pending requests, switch the active profile, or change policy without
  explicit user approval. By default they can only trigger ASK by attempting an
  operation. A profile may explicitly let an agent propose live policy or prompt
  edits, always as ASK: a daemon-validated diff approved with Touch ID in the
  trusted UI and committed by the daemon (D23).
- Milestones (D1): a cooperative milestone runs the daemon as the user and makes
  no containment claim; the guarded milestone moves authority to a service UID.
- ASK keeps today's choices in the trusted UI: deny, allow once, or save
  daemon-derived rule(s) after user review. Past decisions are auditable and can
  become rules through the same reviewed path.
- A separate user approval/profile-management window is required: a Tauri app
  whose decisions need Touch ID (D3, D4, D8).
- Children inherit a parent permission ceiling. Only explicit user approval can
  authorize an elevation, including when a shell launches another harness.
- Guarded operation always fails closed when enforcement cannot be verified.
  There is no automatic unguarded fallback or emergency-bypass feature in scope.
- Preserve existing profile/rule semantics and migrate existing profiles. Changes
  necessary to enforce the new security model must be explicit and documented.
- Keep Pi working throughout incremental extraction. Do not simultaneously replace
  the implementation and the test oracle.
- No SQLite in v1: a daemon-owned JSONC store with a schema version (D21, D22).
- Installation: Homebrew distribution, a user-run `sudo guard install` at the
  guarded milestone creating a service UID and LaunchDaemon, no required
  launcher, and no privileged helper (D1, D10, D11, D13).

## Current code and evidence

The implementation package is `home/.pi/agent/packages/pi-guard/`. The separate
`home/.pi/agent/pi-guard/` directory contains user JSONC configuration and prompts.
Paths below are relative to the implementation package unless stated otherwise.

- `extensions/guard.ts` is approximately 4,900 lines and combines policy evaluation,
  session posture, Pi lifecycle, permission interactions (including the shared
  rule-editor session), profile authoring, sandbox execution, explanations, and
  runtime state. Moving existing modules alone will not complete the separation.
- Existing reusable pieces include `modules/policyHelpers.ts`, `policy.ts`,
  `profileStore.ts`, `profileConfig.ts`, `startupProfile.ts`, `ruleSpecificity.ts`,
  `ruleEditorDomain.ts`, `posture.ts`, `terminalText.ts`, `shell/`, `sandbox.lib/`,
  and profile-authoring modules. One decision seam already exists:
  `resolveBashGate` in `guard.ts` serves both the Bash gate and
  `/permissions explain` (`integrationTests/explainParity.test.ts`).
- Harness coupling also exists outside the extension. For example,
  `modules/protectedPaths.ts` and `modules/ruleSets.lib/paths.ts` use Pi's
  agent-directory resolution, and parts of `sandbox.lib/` import the Pi SDK.
  Inventory runtime SDK dependencies rather than assuming `modules/` is portable.
- Rule editing already has a Pi-free domain model (`modules/ruleEditorDomain.ts`)
  behind one TUI editor (`profileRuleEditor.ts`) shared by inline ASK,
  `/profile-add`, and `/profile-edit`. Profile commit/validation in
  `profileConfig.ts` and `profileAuthoringModel.ts` is UI-free.
  `profileAuthoringFlow.ts`, the other `profile*Editor.ts` files,
  `permissionUi.ts`, `promptSections.ts`, and `startupProfile.ts` still import Pi
  SDK/TUI code.
- Request and rule text is displayed through the core export
  `terminalSafeText` (`modules/core.lib/terminalText.ts`), which escapes
  control, bidi, and invisible characters. The rule editor escapes every value
  it shows. Until 2026-12-03 the permission prompt escaped only custom-tool
  arguments: Bash commands and paths reached it raw, so an agent-supplied
  right-to-left override, ESC/CSI sequence or C1 control acted on the
  terminal. Every agent-supplied value in the Bash, path and custom-tool ASK
  text is now escaped where it is formatted (Guard's own colored decision
  labels stay styled), with a harness regression test
  (`integrationTests/permissionModalText.test.ts`). Any trusted UI must keep
  equivalent display sanitization.
- Unconfigured custom tools (including MCP tools, `webfetch`, and Pi's
  `powershell`) no longer pass unchecked: they resolve through the profile's
  implicit ASK. Every shipped profile includes `ruleset:codemode` (outer call
  allowed; nested calls are gated individually) and `ruleset:subagents`
  (`subagent`, `subagent_message`, `ask_question`). `pi-webfetch` dropped its own
  per-origin approval, so pi-guard is the only approval layer for network fetch.
- Session postures (`modules/posture.ts`) resolve every ASK left after
  composition: `PI_GUARD_POSTURE=deny|allow` at launch, or `/posture` during a
  session, which also writes `process.env`. `allow` approves before the UI check,
  so it approves even without a UI. The `pi-guard-subagents` launcher forwards
  the parent's posture to children. A posture revision counter makes answers
  given before a posture change stale. This conflicts with several invariants
  below; see [D14](#decision-register).
- Input integrity is now an invariant: inputs with an own `__proto__` key are
  refused, rule/input lookups use own keys only, and restarted evaluations reset
  Pi's executed args object in place rather than replacing it.
- `alternatives` was removed from every rule schema (folded into multiline
  guidance) with no compatibility parser: a legacy rule fails validation and
  permissions fail closed. The profile schema has no version field or migration
  mechanism today.
- Policy vocabulary is Pi-shaped. Profiles key `tools` by Pi tool names (for
  example `bash` in `modules/profiles.lib/base.ts`) and path patterns are relative
  to Pi's startup directory. Other harnesses expose different tools and roots.
- Prompt content is already additive. On every `before_agent_start`, the extension
  sets one named `pi_guard` system-prompt section (`modules/promptSections.ts`
  never replaces prompt text) containing the active profile name, sandbox status,
  and `promptFile` content. Because it is rebuilt per turn, it follows profile
  and sandbox changes.
- `modules/workerProfileAuthority.ts` persists worker-bound user selections with
  ownership/mode checks. This is migration input, not sufficient evidence of
  isolation from processes running under the same OS user.
- `integrationTests/support/extensionHarness.ts` loads the real extension and
  supplies fake host/UI boundaries. Existing suites exercise keyboard-driven
  authoring, policy decisions, configuration races, and real sandbox execution.
- `integrationTests/codemodeSecurity.test.ts` and `codemodePermissionUi.test.ts`
  also exercise real SDK sessions; preserve this stronger host-wiring coverage.
- Some tests directly import implementation helpers, assert UI call counts, or use
  other hand-built extension harnesses (`integrationTests/guard.test.ts`,
  `profileConfig.test.ts`). `gitlabSkillsProfile.test.ts` and
  `infraProfile.test.ts` load the real personal `profiles.jsonc` (replaced
  2026-12-01 by synthetic profiles; see Phase 2 step 6). Audit these
  before deciding which tests to lift, retain, or replace.
- The enforcing code, policy, and hook configuration currently run from the
  dotfiles checkout. `setup.sh` links `~/.pi/agent/packages/pi-guard` (and
  `pi-guard-subagents`) and `~/.pi/agent/settings.json` into this repository.
  `setup-personal.sh` (`scripts/setup/personal-macos.sh`) links
  `~/.pi/agent/pi-guard/profiles.jsonc`, its `prompts/`, and
  `~/.claude/settings.json` into it, and `setup.sh` merges repository hooks into
  the Claude settings. Any agent that can write this repository can therefore
  change Guard code, policy, prompt content, or Claude Code hook configuration.
  `~/.codex/config.toml` is currently an unlinked file.
- `PI_GUARD_PROFILE_CONFIG` selects the authoritative profile file from the
  environment; tests (including `pi-guard-subagents`, which points it at an empty
  committed fixture and clears `PI_GUARD_POSTURE`) and `guard-profile.mjs` use it.
- `package.json` runs static checks through `pretest` before `vitest run`.
  Dependency-cruiser already enforces module and public-library boundaries.

Initial inspection did not find an existing daemon/extraction plan. Related work
must be reconciled, not silently superseded:

- [Only UI profile switching](only-ui-profile-switching.md).
- [Codemode guard boundaries and transparency](codemode-guard-boundaries-and-transparency.md).
- [Worker containment and Bash policy](../../../../../../plans/worker-containment-and-bash-policy.md).
- [Subagent capability relaxation](../../../../../../plans/subagent-capability-relaxation.md).
- [Git capabilities, repository scope, and runtime discovery](git-capabilities-and-repository-scope.md),
  which affects how a session root and repository scope are established.

No baseline tests were run during planning; the inspected worktree had no
package-local `node_modules`. Phase 0 must establish the actual baseline.

## Security model and non-negotiable invariants

### Trust and coverage

Treat agent-authored tool inputs, command strings, workspace content, claimed
session/parent identities, environment variables, and supplied
approval IDs as untrusted. The model and its reachable subprocesses must not gain
policy-administration authority simply because they run as the human's OS user.

The OS and the verified harness/adapter runtime are trusted components. Malicious
kernel code or a human administrator deliberately disabling protection is not the
threat model. Agent-driven disabling, alternate launches, malicious workspace
configuration, and access to another client's authority are in the threat model.
Arbitrary extension/plugin code is not automatically trusted: establish what may
load into a certified harness and how that configuration is protected.

A separately started unguarded application is not magically covered by a local
daemon. Clearly delimit certified guarded sessions; prevent guarded processes
from escaping their boundary by launching an unguarded child or remote executor.
Unknown tool/extension execution paths must be governed or unavailable, not
silently classified as covered.

### Authority and approval

- Separate request/evaluation authority from user approval/administration authority.
  A local URL, CORS check, same-user file mode, or token readable by the agent is
  not sufficient proof of a trusted user action.
- Protect policy, referenced prompt content, worker authority, hook configuration,
  adapter/service executables, startup configuration, and approval credentials.
  Account for replacement, symlink/ancestor changes, and configuration reloads.
- Separate Guard source from the installed, enforcing copy. Guard source is not
  a Guard path: normal profile rules govern it, and Guard ships as a portable
  CLI/package for users without the source (D23). The daemon, adapters, and the
  hook configuration that loads them run from a protected install that changes
  only through a trusted user install/upgrade action and is not editable through
  any profile. Repository-linked installation cannot remain the guarded
  deployment path for these files.
- Evaluate protection against process signals, debugging/injection, IPC spoofing,
  automation of the approval window, and theft/replay of approval credentials.
- User approval binds to the exact operation or change, session/lineage, effective
  scope, policy revision, and relevant execution context. It cannot authorize
  another request, be replayed, or survive cancellation as a reusable permission.
- Parent ceilings constrain effective capabilities, not profile-name strings.
  Do not implement a speculative wildcard-policy subset comparator. Reuse policy
  evaluation as an intersection/ceiling where possible and prove how filesystem,
  network, tools, prompts, and runtime grants compose without expansion.
- Profile selection, sandbox toggles, startup flags, persisted session choices,
  directory bindings, and environment variables cannot independently grant new
  authority. A trusted user launch choice may authorize a session; a process
  cannot impersonate that choice by setting an environment variable.
- Rule and profile changes are committed only through trusted-UI user actions: a
  pending ASK, an audited past decision, user-initiated profile authoring
  (today's `/profile-add` and `/profile-edit`), or an agent-proposed edit that a
  profile explicitly raised to ASK (D23). For the last, the UI shows the
  daemon-computed effective diff, escaped like any request text, not the agent's
  description of it. Today Pi offers "No (default)",
  "Allow once", and "Save rule(s) to profile…" (`askPermissionChoices` in
  `modules/profileUpdate.ts`; Save is offered only when the active profile is
  user-owned) for Bash, path, and custom-tool ASKs through one shared editor. The
  agent has no proposal tool. Preserve that: the daemon derives candidate rules
  from the recorded request, the user reviews/edits them in the trusted UI, and
  the daemon commits. Outside a D23 profile, no agent-supplied text becomes a
  rule or explanation shown as authoritative. Under a D23 profile, crafted-diff
  social engineering is a recorded residual risk, bounded by showing the
  effective change rather than the proposal's wording.
- Saving is not approval. Today a save commits and then re-evaluates the captured
  request; a stale revision writes nothing. Keep that contract: the
  re-evaluation is a fresh decision, still bound to the live, uncancelled call.
- Saving a rule while a call is pending must not leak a decision across the
  boundary. If the host hook times out or the call is cancelled first, that call
  is denied. Otherwise a rule saved during an ASK may allow that same call
  through the post-save re-evaluation, as Pi does today ([D16](#decision-register)).
- Postures, `transform:allow-asks`-style implicit-ASK decisions, and any other
  standing "approve remaining ASKs" setting are authority, not preferences. Who
  may set them, and whether `allow` exists in guarded mode, is
  [D14](#decision-register).
- Direct external file edits/imports do not silently become authoritative.
  Migration and later import must cross the trusted user authorization boundary.

### Cross-harness policy vocabulary

- Policy is written once against normalized operations (shell command, path
  read/write/edit, search, network fetch, custom/MCP tool, child launch), not per
  harness. Existing profile keys remain valid as the names of those operations;
  do not fork rule registries per harness.
- Each adapter maps every native tool to a normalized operation, including tools
  Pi lacks (for example separate glob/grep/write tools or patch application).
  A native tool with no mapping, like any custom/MCP tool, resolves through
  implicit ASK. Policy can annotate tool arguments as `readPath`/`writePath` so
  path and protected-path rules apply to them ([D15](#decision-register)).
- Path patterns resolve against a session root the daemon fixes at session start
  from the harness-reported startup directory of each launch; later cwd changes
  within the session never move it
  ([D18](#decision-register)).
- Guard prompt content (profile name, sandbox status, `promptFile`) stays
  additive guidance, never a replacement prompt and never enforcement. The
  daemon renders it from protected state; adapters only deliver it, through the
  host's additive context injection (for example Claude Code `UserPromptSubmit`
  or `SessionStart` additional context, or Codex equivalents, to be verified).
  Prefer per-turn injection so content tracks profile/sandbox changes as Pi's
  does; session-start-only delivery must refresh or state that it can go stale.
- Delivery placement may differ from Pi (user-turn context rather than a system
  prompt section); record that per harness. A harness with no additive injection
  point has a documented limitation, not a certification blocker.

### Enforcement and lifecycle

- Validate requests and responses against versioned runtime schemas. Reject
  malformed, unsupported, oversized, or incompatible data with specific errors.
- Guard hooks return only allow or deny. They never defer to a host's native
  permission prompt, because host UI, permission modes (for example bypass or
  auto modes), and host allow rules are not trusted approval channels. Host
  settings may add restrictions but must never skip or override a Guard deny.
- Approval and execution must be bound together. Revalidate revisions and relevant
  command/path/cwd/sandbox context after waits and immediately before execution.
  A preflight or reusable bearer approval is not a lock against change.
- Containment must cover approved command descendants and agent-accessible
  alternative execution paths. Native read/write/edit tools and custom/MCP tools
  require their own coverage assessment; a Bash sandbox does not contain them.
- A daemon crash, disconnect, timeout, hook error, untrusted/skipped hook,
  incompatible host version, or unavailable backend cannot silently permit an
  operation. Verify actual host behavior, including already-running sessions.
- Define handling for in-flight execution on daemon loss, revocation, profile
  changes, and parent termination. Pending work must not start after cancellation;
  already-completed effects are not rolled back, and must not be presented as such.
- UI absence means ASK cannot be approved. (Today an `allow` posture approves
  without a UI; the daemon model reverses that unless D14 decides otherwise.)
  Bound queues, resource consumption,
  retries, and notifications so a client cannot create unlimited windows.

## Target responsibilities, not yet a package layout

```text
Pi extension ─────────┐
Claude Code hooks ────┼── local authenticated boundary ── Guard daemon
Codex hooks ──────────┘                                  │
                                                       ├─ policy resolution
Trusted user UI ── distinct administration authority ───┤─ request/approval state
                                                       ├─ protected profile store
                                                       ├─ execution/containment binding
                                                       └─ bounded audit/lifecycle state
```

- **Portable core:** schemas, composition, matching, decisions, explanations, and
  capability/ceiling semantics. No Pi SDK/TUI or harness lifecycle imports.
- **Daemon:** authoritative sessions/lineage, revisioned state, request queues,
  approvals, commits, lifecycle, and execution/backend coordination.
- **Adapters:** normalize actual host events, preserve call identity/cancellation,
  translate decisions, and provide status/explanations. Never duplicate the policy
  engine or persist independent administrative authority.
- **Trusted UI:** identify the requesting session, display concrete diffs/effective
  permission changes, collect explicit user decisions, and administer profiles.
- **OS integration:** `guard-exec` per-command Seatbelt containment (D5), the
  launchd job (user LaunchAgent, then service-UID LaunchDaemon; D1), Rust hook
  shims, and the optional `guard run` launcher (D10).

Choose public boundaries and packaging after mapping dependencies. Do not move
files into a new directory structure merely to make the diagram look implemented.

## Phases

Phases 0–3 change no authority. Phase 4 delivers the cooperative Pi milestone
(D1): the daemon runs as the user and makes no containment claim. Phase 5 brings
Claude Code and Codex CLIs onto the same cooperative daemon. Phase 6 is the
guarded milestone: service UID, protected install, and certification. Phase 7
migrates users and retires in-process authority. Phases 0 and 1 run in parallel;
each later phase starts only after the previous gate passes and its frozen
changes pass two-reviewer review.

### Phase 0 — baseline and test audit (finish)

Done: static test inventory, behavior-to-test matrix, gaps, and ordered backlog
([phase 0 audit](harness-agnostic-guard-server/phase-0-test-audit.md)).

1. In a clean worktree, run `npm ci` then `npm test` in `pi-guard` and
   `pi-guard-subagents`, with `PI_GUARD_PROFILE_CONFIG` and `PI_GUARD_POSTURE`
   sanitized the way the Vitest configs already do. Record the revision, Node,
   npm, Pi SDK, and sandbox-runtime versions, exact commands, durations, and
   failures.
2. Run `npm pack --dry-run` for both packages and record the file lists.
3. Give every failure a disposition: fixed in its own commit before Phase 2, or
   recorded as a known failure with an owner and reason.
4. Replace decision IDs in the coverage matrix with the decided outcomes
   (D14–D16 and D18), so every row has a definite expected result.

**Gate:** the baseline is reproducible and committed in the phase 0 document. No
green claim until the commands pass.

**Gate status (2026-11-06): met.** Steps 1–4 are recorded in the
[baseline](harness-agnostic-guard-server/phase-0-test-audit.md#baseline). `npm
test` passes in both packages outside an agent sandbox, `pi-guard` at `513fb14`.
Every failure found has a disposition: F1 (agent sandbox) is environmental, and
F2 (plan-doc formatting) and F3 (CPU-heavy tests over the default timeout) are
fixed in their own commits. The matrix states decided outcomes.

### Phase 1 — run the probes and close feasibility

Done: threat model, Pi capability matrix, coupling inventory, storage
evaluation, and decisions D1–D23. Remaining work is probe evidence. Probes use
disposable HOME/config and accounts, never live settings or running sessions.

1. **Claude Code CLI** (pin the exact version; 2.1.316 is active): add a runner
   around the existing fixtures (`fake_api.py`, `mcp_probe_server.py`,
   `probe_hook.py`) and update `lib.sh`'s default version. Cover PreToolUse
   allow, deny, ask, exit 2, timeout, and malformed replies; the default hook
   timeout; `updatedInput` rewriting Bash to a shim; MCP tool gating; a hook deny
   under every permission mode and allow rule; the hook-disabling flags, env, and
   project `disableAllHooks` (D10 residuals); SessionStart cwd (D18); and
   additional-context injection for prompt content.
2. **Codex CLI:** finish `00-offline-inventory.sh` step 4, then run `10`, `20`,
   `30`, and `40`. Settle B1: if hook errors or timeouts let calls through,
   Codex is "not certified" (D9) until upstream changes.
3. **Pi:** probe path mutation by a later `tool_call` handler, RPC-mode custom
   UI, whether Guard can be guaranteed to be the last handler, `-e` load
   failures, and posture across reload, resume, and RPC.
4. **Load blocking (D7):** per harness, how Guard can prevent an extension,
   plugin, or MCP server from loading (flags, config overrides, load events).
   Record which components become unavailable in guarded mode.
5. **Desktop apps (B4):** whether Claude Desktop and the Codex app load user
   hooks and honor the `guard-exec` Bash rewrite.
6. **Latency:** measure process spawn plus a socket round-trip for a Rust shim
   and for Node; set the per-call latency budget.
7. **Seatbelt self-check (B6):** define the startup check (a profile compiles
   and a write to a Guard path is observed to fail) for Phase 4 to reuse.
8. Commit raw results (versions, commands, output) under `probes/results/`, and
   update the capability matrices with each claim tagged probe-backed or
   doc-sourced.

**Gate:** every scoped harness has either a recorded enforceable path or a
recorded "not certified" status, and the latency budget is set.

**Gate status (2026-11-06, revised after review 2026-11-09): met.** Steps 1–4
and 6–8 ran against Claude Code 2.1.316 (and, headless, the Desktop-bundled
2.1.317 binary), Codex CLI 0.162.0-alpha.17.2, and Pi 1.3.0, each through its
real CLI with a scripted local fake model, disposable homes, and no live
settings. Not run, and disclosed: the GUI half of step 5 (manual steps in the
Claude and Codex results READMEs), and Codex's managed-config cases M1–M3,
which need a disposable host. Raw results, READMEs, and per-adapter
`expected.json` baselines are in `probes/results/{claude-code,codex,pi,latency,seatbelt}/`;
the [capability matrix](harness-agnostic-guard-server/phase-1-threat-model-ui-deployment.md#harness-capability-matrix-phase-1-probes)
tags each claim probe-backed or doc-sourced. Two independent reviewers checked
the results; their agreed corrections are applied and the affected probes
rerun.

| Harness                 | Status                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Pi 1.3.0                | Enforceable: the adapter owns `execute()` of every governed tool, and a governed tool name that `getAllTools()` attributes to another extension is gated as a custom tool (P5); `guard run pi` uses `-e <guard>` without `-ne`. Residuals: a missing configured Guard path starts unguarded (`guard doctor` warns); in a plain session a trusted project extension loads before a settings-loaded Guard and can own a governed tool (gated as a custom tool); RPC cannot answer an ASK (moot with the trusted UI). |
| Claude Code CLI 2.1.316 | Enforceable deny path: JSON deny or exit 2 blocks in every permission mode and allow rule that would otherwise run the call (each row has a no-hook control); the shim sets `onFailure: "block"` and an explicit timeout. The `guard-exec` rewrite works but another rewriting hook can override it, so Bash is contained only when Guard is the only Bash-matching hook; otherwise Bash calls are denied (P1).                                                                                                    |
| Claude Desktop          | Not certified until the manual GUI probe runs. Its bundled 2.1.317 CLI matches the CLI headless (H1–H5).                                                                                                                                                                                                                                                                                                                                                                                                           |
| Codex CLI 0.162         | **Not certified (B1 confirmed):** timeouts, killed hooks, exit 1, and malformed replies fail open. An explicit deny with a reason works and is the cooperative subset.                                                                                                                                                                                                                                                                                                                                             |
| Codex app               | Not certified (same engine as the CLI, so B1 applies). Manual GUI steps are in the Codex results README.                                                                                                                                                                                                                                                                                                                                                                                                           |

Unavailable in guarded mode (step 4), as far as the probes show:

- **Pi:** probed: `-ne -e <guard>` loads no other extension or package
  unless the launcher adds it with `-e`, and drops built-in MCP unless Guard
  provides `/mcp`. P5 chose `-e <guard>` without `-ne` instead, so the 6
  packages and 4 extensions in D7's 2026-11-06 inventory (all repository
  code) keep loading after Guard, and a governed tool one of them owns is
  gated as a custom tool. How D7's load-time ASK applies to Pi extension code
  without `-ne` is open for Phase 4.
- **Claude Code:** no component is unavailable by default; MCP servers and
  plugins are blocked by `guard run` `--settings` (`deniedMcpServers`,
  `--strict-mcp-config`, `enabledPlugins: false`) until approved. In plain sessions a project `.mcp.json` starts its server at launch;
  preflight records it and its tool calls are gated as custom tools (P2).
  `guard run claude`'s `--setting-sources ""` (P1) also drops user and
  project hooks (H6) and the other settings in those files; whether it also
  stops a project `.mcp.json` server is unprobed, so it is paired with
  `--strict-mcp-config`.
- **Codex:** moot while not certified. The probed controls are
  `-c mcp_servers.<name>.enabled=false` per server and plugins only as a whole
  (`--disable plugins`) or per plugin in a config file; a plugin's MCP server
  cannot be disabled by name.

Latency budget (p95 added per guarded call, warm daemon): Claude Code ≤ 15 ms,
Codex ≤ 30 ms, Pi ≤ 6 ms, plus ≤ 25 ms for a `guard-exec` Bash call (at risk:
the measured shim and `sandbox-exec` parts already sum to about 15 ms p95 with a
minimal profile). Measured:
the Rust shim (spawn plus socket round trip) at 2.9–3.5 ms p50 and 4.6–4.8 ms
p95 against 37–38 / 41–44 ms for Node, and `sandbox-exec` with a Guard-deny
profile at 10.3 ms p95. Allocations still to measure: Claude's in-host hook
dispatch, and policy evaluation in the daemon
([latency](harness-agnostic-guard-server/probes/results/latency/README.md)).
The Seatbelt self-check is defined in
[seatbelt results](harness-agnostic-guard-server/probes/results/seatbelt/README.md).
Findings that bear on decisions are listed as P1–P8 under
[Phase 1 probe findings](#phase-1-probe-findings-and-decisions).

### Phase 2 — characterization coverage

Implement the phase 0 backlog against unchanged production behavior, in its
order ([§4 of the audit](harness-agnostic-guard-server/phase-0-test-audit.md#4-characterization-backlog-phase-2-ordered)):

1. Validate harness tool inputs and `decision-table.json` against schemas
   (backlog 1–2).
2. Add real-SDK anchors for built-in tools and real-UI deny/save (3, 5).
3. Characterize ASK cancellation, prompt sections, and the session-root pin
   (4, 6, 12).
4. Lift hand-built harness tests onto `createExtensionHarness` and re-home the
   `gateBash` cases (7–9). Replace I/O-call and UI-count assertions with
   outcome assertions (13–14).
5. Add symlink/ancestor-swap and tamper characterization (10–11).
6. Copy production-profile cases into committed fixtures instead of loading the
   personal `profiles.jsonc` (16). Add a real `pi --guard-profile` process test
   (17).
   - Superseded 2026-12-01 for (16): synthetic profiles in
     `customProfileRules.test.ts` replace the copy, and
     `tests/pi-guard-profiles.test.sh` checks outside the package that the
     personal file loads and composes.
7. Tag tests whose expected outcome will change on purpose, with the decision
   that changes it (18): posture escalation (D14), env forwarding to children
   (D10, D14), path annotations (D15).

**Gate:** characterization passes against unchanged behavior, except separately
approved fixes. A test that misses a deliberately broken gate or wiring path is
strengthened before moving on.

**Gate status (2026-11-11): met.** Backlog items 1–14 and 16–18 are implemented
(item 15 is Phase 3 work). The characterization changed no production
behavior. Production changes followed, each authorized by Taylor: G1 (with
its pnpm read exemption) and the P2 harness-config asks.

- The harness validates every built-in tool call against the real SDK
  schemas, which exposed and fixed about 45 drifted fixtures.
- New real-SDK, real-InteractiveMode and real `pi` process anchors cover:
  - built-in tools and search rewriting;
  - deny and save;
  - ASK cancellation;
  - the prompt section and the session root;
  - `--guard-profile`.
- The hand-built harnesses and all 54 direct `gateBash` calls now go
  through the real extension. Item 13's I/O oracles and item 14's UI counts
  are replaced by file and dialog outcomes.
- New symlink, tamper and production-profile-fixture tests (the fixture was
  later replaced by synthetic profiles; see step 6).
- `RPL:`, `Dnn:` and `T8:` tags mark only tests whose outcome changes on
  purpose.
- **P2/P4 (decided 2026-11-11, Taylor):** agent writes to workspace harness
  config and shell startup files are profile-dependent, and the built-in
  default profiles ask. Shell startup files already asked; harness config
  now asks in `builtin:default` and `builtin:default-with-net`, while
  stricter built-ins keep their denies. The asks are best-effort; a
  reliable ask floor is planned in
  [`harness-config-ask-floor.md`](harness-config-ask-floor.md).
- **G1 (fixed):** a workspace link with an unprotected name reached a
  protected target through the gate. Protected-path rules now also apply to
  the path a request reaches through links, and a path that cannot be
  resolved is denied with Guard guidance. Absolute protected denies
  written under a linked directory now match too; exemptions are never
  resolved through links. A shell `..` is applied to what the link before
  it reaches, as the kernel applies it, and `cd` tracking follows bash's
  `-P` and its physical fallback: a `cd` whose two spellings disagree is
  judged on both directories, and later relative operands fail closed; the
  audit lists the remaining `cd` residuals and over-asks. Every ordinary
  rule now also applies to the path a link reaches, the stricter decision
  winning; absolute (`/…`) rule prefixes are resolved through links when a
  policy takes effect, and denies and asks also follow a link's current
  target (`~/` patterns are home-expanded first). One residual is accepted because the kernel sandbox is
  the boundary (Bash globs outside the readers and link-following
  traversal). Reads of pnpm dependencies through their `node_modules`
  entries are exempt from the store's protected rules, by the read tools
  and proven Bash readers, and ask outside the workspace unless a rule
  allows the store; writes stay denied. Bash commands not proven to be
  readers (`node`, `rg`, `grep`) stay denied there, a documented
  over-deny planned in
  [`bash-read-operand-roles.md`](bash-read-operand-roles.md). The audit's
  finding 1 also records the
  remaining link and home-relative pattern gaps and documents the T8 race.
- **ASK cancellation:** Guard does enforce it itself, in
  `modules/permissionUi.ts`. A Guard-only test now proves it, since the
  real-UI tests pass whatever Guard does.

Every new test was mutation-checked against the gate or wiring path it
claims. The surviving mutants are equivalent ones, named in the audit.

`npm test` passes in both packages outside an agent sandbox:

- `pi-guard`: 72 files, 3475 passed, 1 opt-in skip.
- `pi-guard-subagents`: 11 files, 99 passed, 2 live-model skips.

Two independent reviewers reviewed the change and approved the final version
(`2bfc884`). Their agreed findings are applied; one finding each was withdrawn
or rejected on evidence. The
[audit's §6](harness-agnostic-guard-server/phase-0-test-audit.md#6-phase-2-characterization-coverage)
maps each item to its tests and mutation checks, and records the findings.

### Phase 3 — portable core (no authority change)

One responsibility per reviewable change. Pi keeps calling the same evaluator
through the new public boundary, and differential cases run the old and new
entry points throughout.

1. **Operation contracts:** TypeBox schemas for normalized operations (shell
   command, path read/write/edit, search, network fetch, custom/MCP tool, child
   launch, component load), with Pi's mapping first.
2. **Decision API:** export `decideBash` (from `resolveBashGate`), the path
   decision, `decideCustomTool`, and explanations. The gates and
   `/permissions explain` use only these.
3. **Explicit runtime inputs:** remove Pi agent-directory discovery from
   `protectedPaths.ts`, `ruleSets.lib/paths.ts`, and `sandbox.lib/` in favor of
   validated inputs (session root, Guard paths, home).
4. **Path annotations (D15):** a per-tool policy field mapping argument keys to
   `readPath`/`writePath`, applying path and protected-path rules to them.
   Unannotated tools show "no path protection" in the ASK. This is new behavior,
   so it lands as its own step with acceptance tests for native and custom tools.
5. **Schema version (D22):** add a version field and migration registry. Use the
   `alternatives` fold as the first migration fixture; unknown versions fail
   closed.
6. **Authoring seam:** `ruleEditorDomain` plus the `profileConfig` commit path
   as a UI-free API: open draft, edit, validate, effective diff, commit.
7. **Display sanitization:** `terminalText` as the core export every renderer
   uses.
8. **Boundaries:** dependency-cruiser rules so core cannot import Pi SDK/TUI,
   daemon transport, or adapters.

**Gate:** the original Pi behavioral and real-sandbox suites plus the new core
contract tests pass; static, dependency, and schema checks pass; no parallel
evaluator remains.

**Gate status (2026-12-03): met** on branch `guard-phase3-core-87fc70` (from
`main` `1f13296`, not merged). `npm test` (all static, dependency, knip,
schema and prettier checks, then 78 files and 3761 tests) passes in pi-guard;
pi-guard-subagents passes unchanged (98 tests, 2 skipped; its real-tmux child
test needs a rerun under heavy load). Pi's gates and `/permissions explain`
decide only through `modules/core.lib`; dependency-cruiser enforces that and
keeps the Pi SDK, the Pi catalog and adapters out of the core. The
differential suite (`coreDifferential.test.ts`) checks Pi's wiring against
the core API and explain parity; preservation of main's decisions rests on
the unchanged behavioral suites. Every new contract test was
mutation-checked; the only survivors are mutants of code both entries share
(caught by the behavioral suites) and two defense-in-depth prompt escapes
whose input carries no agent text.

- What each step delivered: operation schemas and Pi's mapping with a
  `ToolOwner` input for P5 (Pi passes `guard`); the decision and explanation
  API, with explain deciding the same `Operation` the gate builds;
  `RuntimeInputs` (`home`, `agentDir`) behind a memoized catalog factory;
  D15 path annotations; the D22 version field and migration registry (a
  file without `version` is current); the authoring seam with a
  type-exhaustive effective diff that includes runtime requirements;
  `terminalSafeText` as a core export; and the boundary rules. Audit
  backlog item 15 (the core API seam) is step 2.
- D15 as built: annotation keys are property paths, as in `match`; a path
  deny denies the call; a path ASK suppresses `Save rule(s) to profile…`;
  `PI_SUBAGENT_PERMISSIBLE_GLOBS` bounds `writePath` values as it bounds
  `edit` and `write`. Annotations are best-effort (D15, updated
  2026-12-04): an omitted or `null` argument is not path-checked, and the
  prompt and `/permissions explain` name it; any other non-string value,
  including `null` inside an array, denies.
  - **2026-12-04:** the best-effort change adds path-annotation tests for an
    omitted or `null` argument, a dotted key reached through a string or an
    array without that index (denied as not a path), array-index keys in
    rules and annotations, and explain naming absent arguments for every
    decision. `npm test` then passes 78 files and 3776 tests; the new tests
    were mutation-checked.
- Fixed during the phase, with Taylor's approval: the permission prompt
  showed agent-supplied Bash commands and paths raw (see
  [Current code](#current-code-and-evidence)).
- Accepted, not fixed (Taylor, 2026-12-05): a bare `{}` shell word
  normalizes to an empty command and is dropped, so `ls; {}` is decided on
  `ls` alone. This behavior predates Phase 3. `{}` runs something only if a
  program or function of that name already exists, and any argument,
  redirect, env prefix, path or same-command definition makes Guard check it.
- Deferred to Phase 4 (now its step 12, Phase 3 carry-overs): the session root and Guard paths as runtime inputs;
  `~` expansion still uses the process `homedir()` (`shell/pathPolicy.ts`,
  `canonicalPath.ts`, `directoryGlobs.ts`, `sandbox.lib/translate.ts`);
  explain still reads the profile file from disk when it is not given one;
  `sandbox.lib/` still imports the Pi SDK and moves to `guard-exec`; the
  catalog-to-runtime link is an identity WeakMap rather than an explicit
  loader input; and `effectiveProfileDiff` covers only the edited profile,
  not profiles that `extends` it (D23).
- Review: two independent reviewers (correctness; reuse and types) over the
  frozen change, cross-checked; every finding both agreed on is fixed.
  Follow-ups they left for Taylor are listed in the hand-over report.

### Phase 4 — cooperative daemon, trusted UI, and Pi adapter (milestone A)

Labelled cooperative (D1): no containment or "guarded" claim. Design state,
protocol, and install layout so Phase 6 changes the principal, not the
protocol.

1. **Daemon:** TypeScript on Node, run by a user LaunchAgent. Separate Unix
   sockets for requests and administration, with kernel peer identity (D12).
   Versioned protocol schemas. Session registration fixes the startup root
   (D18); lineage comes from process ancestry, not client claims.
2. **Store (D21):** daemon-owned JSONC outside the repository, reusing commit,
   validation, and revision code, plus `fsync` and one backup generation.
   Drop the cross-process lock and force-write. External edits are detected and
   fail closed; import goes through the UI. Authority state lives in versioned
   state files. Audit is bounded, redacted JSONL with enough detail to derive
   rules. Pending requests are in memory and denied on restart.
3. **Requests:** evaluate, request, cancel, and status. The adapter owns expiry
   (D19); a cancel or disconnect denies. Approval binding includes the policy
   revision and posture revision. Save then re-evaluate may allow the same call
   (D16).
4. **Postures (D14):** daemon-held. The env value is honored only for top-level
   sessions; `/posture allow` needs Touch ID in the UI; children are capped by
   ancestry.
5. **Trusted UI (D8, D3, D4):** a Tauri app whose TypeScript views render daemon
   view models. It covers:
   - the ASK panel (deny, allow once, save rules) using the core rule editor;
   - the audit view with "create rules from this decision";
   - profile authoring and selection;
   - worker elevation (D20) and D23 policy-edit review;
   - load-time ASK (D7);
   - profile picks for sessions the daemon did not launch (D6).

   Every decision needs Touch ID through a custom LocalAuthentication plugin.
   Views are tested with Vitest and browser Playwright; macOS gets a thin smoke
   test.

6. **`guard-exec` (Rust):** runs a single-use, daemon-bound command spec under a
   per-command Seatbelt profile with Guard paths write-denied (D5), after the
   Seatbelt self-check (B6).
7. **Pi adapter:** pi-guard becomes a thin client. `tool_call` goes to the
   daemon, the prompt section is rendered by the daemon, commands open UI
   requests, and status/explain come from the daemon. Keep the input-integrity
   invariants (`__proto__` refusal, in-place argument reset). Phase 1 showed a
   later `tool_call` handler can rewrite inputs after Guard decides, so the
   adapter re-registers every governed tool and re-checks the final arguments
   in `execute()`. A governed tool name that `getAllTools()` attributes to
   another extension is gated as a custom tool (P5: implicit ASK, D15
   annotations), not denied. `guard run pi` uses `-e <guard>` without `-ne`,
   and `guard doctor` warns when the configured Guard path is missing.
8. **Pi host-contract suite:** turn `probes/pi/` and
   `probes/results/pi/expected.json` into the Pi adapter's own suite, run
   against the real `pi` binary with a scripted model. It asserts every
   `relied` and `residual` entry per Pi version and runs on macOS as a separate
   command (it needs real binaries and runs outside agent sandboxes), not in
   `npm test`.
9. **Subagents:** `pi-guard-subagents` launch, preflight, and worker selection go
   through daemon lineage. Retire posture and profile env forwarding as
   authority.
10. **Development and tests:** disposable, non-authoritative daemons honor
    `PI_GUARD_PROFILE_CONFIG` (D17). The Pi acceptance suite runs against a real
    daemon, adapter, and UI test boundary.
11. **Conflicting settings:** `onUnavailable: "warn"`, env-granted postures, and
    direct profile reload produce explicit diagnostics instead of silently
    changing meaning.
12. **Phase 3 carry-overs:** these items were deferred from the portable core and are
    part of this phase's gate, not optional cleanup.
    - Make the session root (D18) and Guard's own paths `RuntimeInputs` fields
      that the daemon supplies. `runtimeInputsKey` must then derive its fields
      from the schema, so that a new input cannot share a cached catalog.
    - Expand `~` from `RuntimeInputs.home`, not the process `homedir()`. This
      affects `shell/pathPolicy.ts`, `canonicalPath.ts`, `directoryGlobs.ts`
      and `core.lib/sandboxPolicy.ts` (formerly `sandbox.lib/translate.ts`).
    - Replace the catalog-to-runtime identity WeakMap with an explicit loader
      input.
    - Explain receives its policy from the daemon and never reads the profile
      file from disk. `resolveCompositionChain` throws on a missing
      definition or a cycle instead of returning `[name]`.
    - Split `sandbox.lib/` together with step 6. Policy-to-spec translation
      and the coverage report move into the core. Execution, including the Pi
      SDK `BashOperations` and the sandbox-runtime backend, moves behind
      `guard-exec`. Phase 3 does not do this split, because today's
      `SandboxSpec` is shaped for sandbox-runtime, with fields such as
      `enableWeakerNetworkIsolation`. Moving it first would freeze that shape
      as core API before `guard-exec` defines the spec it consumes. The
      translation also takes positional arguments and defaults to
      `process.cwd()`, so it must take one object argument and an explicit
      working directory.
      _Done in M4:_ translation and the session assembly are in the core;
      execution stays in `sandbox.lib/` until M8.
    - Pi passes `owner: "guard"` for every tool today. It must adopt the P5
      owner rule from step 7.
    - `effectiveProfileDiff` reports changes to profiles that `extends` the
      edited one, for the D23 review in the trusted UI (step 5).
    - Explain's path protection keys on `operation.toolName`.
      `notApprovedReason` gives path-rule guidance when a path rule is what
      blocks saving.
    - Make the Pi mapping (`piToolOperations.ts`) throw when `read`, `edit`
      or `write` has no `path`, or `bash` has no `command`, instead of falling
      back.

**Gate:** the Pi acceptance suite passes against the real daemon. Real IPC and
process tests cover malformed requests, cross-client isolation, spoofed
administration, replay, restart, cancellation, bounded concurrency, store
conflicts, and disconnects. Pi is usable day to day on the cooperative daemon.

#### Phase 4 build plan (2026-12-05)

Started on branch `guard-phase4-daemon-807067` from `main` `08724dc`. Each
milestone is a set of single-responsibility commits. Two independent reviewers
review each milestone as a frozen diff before the next milestone builds on it.
The design choices the steps left open are D24–D33 in the
[register](#phase-4-design-decisions), decided by Taylor on 2026-12-06.

| Milestone                       | Steps                                   | Depends on       | Can run alongside |
| ------------------------------- | --------------------------------------- | ---------------- | ----------------- |
| M1 core carry-overs             | 12 (not the split, P5 or Guard paths)   | —                | M2–M4, M6 views   |
| M2 native peer identity         | 1 (D24: peer uid/pid/audit token, ppid) | D24              | M1, M3, M4        |
| M3 protocol and daemon skeleton | 1 (sockets, D25 frames, hello, epoch)   | D25, D26         | M1, M2, M4        |
| M4 `guard-exec` and the split   | 6, 12 (sandbox split)                   | D32              | M1–M3, M6         |
| M5 store, audit, sessions       | 1 (registration, D18 root, lineage), 2  | M2, M3, D30, D31 | M4, M6            |
| M6 trusted UI                   | 5 (views first, then Tauri; D28, D29)   | M3 view models   | M4, M5            |
| M7 session engine, requests     | 3, 4 (engine extracted in-process)      | M1, M5           | M6 shell          |
| M8 Pi adapter                   | 7, 10, 11, 12 (P5 owner rule)           | M4, M7, D33      | M6                |
| M9 subagents and host contract  | 8, 9                                    | M8               | —                 |
| M10 gate                        | Gate: acceptance and IPC/process suites | all              | —                 |

- Rust lives in one Cargo workspace under the package (`native/`): the
  `guard-peer` and `guard-sbpl` library crates, the napi binding,
  `guard-exec`, and the Tauri shell with its presence and panel plugins.
  `package.json` gains `build:rust`, `check:rust` (fmt, clippy, test) and
  `check:ui`, wired into `check:all` so they run with `npm test`.
- M5 (store, audit, sessions) is built: the profile source writer seam, the
  bounded catalog cache, `guardPaths`, the daemon's store with external-edit
  detection, the audit log, `session.register` with its failure codes, process
  lineage, and the approver's view of sessions. What it leaves to M6 and M7
  is listed in "Recorded during Phase 4" below.
- Step 12 stays open until the M10 gate. Its Guard-paths input lands in M5
  with the daemon's D26 tree, its sandbox split is complete (M4, below), and
  its P5 owner rule lands in M8.
- M4 is done, and step 12's sandbox split with it. The translation half moved
  into the core: `translatePolicy`, the coverage report and the `SandboxSpec`
  family live in `modules/core.lib/sandboxPolicy.ts` and leave through the
  core entry. `sandbox.lib/` keeps the probe, the cache, the backend
  lifecycle and the Pi SDK `BashOperations` binding. What M4 did not do moves
  on: swapping Pi's sandbox-runtime execution for `guard-exec` is M8's, and
  the daemon's single `log stream` and its startup self-check (B6) are M7's
  (done, M7 slice 5).
  A translated `SandboxSpec` is checked `satisfies ExecPolicy` at the point
  of translation, which replaces `execPolicyOf`; `enableWeakerNetworkIsolation`
  is no longer a field and the backend derives it from the network.
  `translateSessionSandbox` (`core.lib/sandboxSession.ts`) is the pure session
  assembly: runtime-requirement write paths and Mach services, the user-temp
  exception, `extraWritePaths` and subagent scope additions. It takes the
  scratch and user-temp directories as lazy inputs, because resolving them
  creates a directory or spawns `getconf`, and returns the translation with
  the cache key naming its inputs.
- **`process.platform` in translation (M4 residual):** `sandboxPolicy.ts` still
  reads `process.platform` in two places: Linux refuses glob path patterns
  (the sandbox-runtime Linux backend drops them), and Darwin treats `/var` and
  `/private/var` as one tree. Both describe the machine the daemon runs on,
  which is also where `guard-exec` runs, so they stay. A daemon that translates
  for a different platform than its own would need the platform as an input.
- Suites that need real sockets, processes, nested Seatbelt or Touch ID run
  outside the agent sandbox, with the posture and profile-config environment
  variables unset except in D17 dev-daemon tests. Touch ID and GUI checks are
  written as exact steps for Taylor. No test presented as end-to-end
  simulates a user approval.
- The Pi adapter (M7, M8) keeps the test oracle fixed while the implementation
  moves, in two steps. First, the session logic in `extensions/guard.ts`
  moves into a harness-independent session engine: profile adoption, session
  state, the Bash, path and custom-tool gates, ASK through an approver
  interface, save and re-evaluate, explain, and the prompt section. Pi still
  runs that engine in-process, with today's TUI as its approver, and the
  existing suites pass unchanged. Second, the engine moves behind the daemon,
  and the extension becomes a client. The harness's UI test boundary answers
  ASKs as an approver on the admin socket with the same choices the TUI
  offered, so expectations change only where Phase 4 intentionally changes
  behavior (ASKs answered in the trusted UI rather than in Pi).
- Before the engine serves more than one session, its process-global state
  becomes per-session: path-policy load state in `modules/shell/pathPolicy.ts`
  (`loadedHome` and `loadedResolutions`) becomes a value `loadPathPolicies`
  returns and the gates take (M1 review, 2026-12-06). The built-in catalog
  cache is now bounded to the 64 most recently used runtimes (M5). Its key
  names the inputs the catalog reads and not the session root
  (`runtimeInputCatalogUse`).
- Nothing installs the LaunchAgent or touches `~/.pi`, `~/.claude` or the live
  `profiles.jsonc`.

Recorded during Phase 4:

- **Step 12, Guard paths (M5):** `RuntimeInputs.guardPaths` (a non-empty list
  of absolute paths) is now a runtime input. `guardProtectedPaths` in
  `guardLayout.ts` names the D26 state root, and
  `defaultProtectedPathRules` turns each path into a deny pair (`p` and
  `p/**`, plus the canonical form). `core.lib/sandboxPolicy.ts` turns those into
  `writeDenyRoots`, so D5's kernel write-deny follows. Pi supplies
  `[defaultStateRoot({ home })]` until M8. The catalog protects the shipped
  profiles; the engine's D23 floor (see "D23's floor", below) gives every
  profile the same deny at adoption, so a custom profile that extends no
  built-in protects the tree too. Until M8,
  `resolveProfileConfigPath`, `workerProfileAuthorityDirectory` and
  `resolveUserPromptFilePath` still read `homedir()` when they are used.
- **Step 12, session home (Taylor, 2026-12-07):** Pi reads the session home
  once, when Guard loads, and `~` keeps expanding under it if the process's
  HOME changes later, as the daemon will fix it at session registration.
  This changes four tests in `symlinkGate.test.ts` that pinned `~` following
  the current HOME. Prompt files (`promptFile: "~/…"`) use the same session
  home, and Pi-level tests show the sandbox and directory globs do too.
- **Existing load failures, recorded and not fixed (Taylor, 2026-12-06):**
  Guard throws while it loads when `~/.pi` or `~/.pi/agent` is a dangling link
  (`installedResourceRules`, `modules/ruleSets.lib/paths.ts`) or when HOME is
  not absolute at start. Both are pinned by tests (`startupProfile.test.ts`,
  `symlinkGate.test.ts`). Corrected 2026-12-06: these were first recorded as
  fail open, but Phase 1's probes show Pi 1.3.0 aborts startup with exit 1
  when an extension factory throws
  ([Pi results § 4](harness-agnostic-guard-server/probes/results/pi/README.md)),
  so they fail closed and leave Pi unusable. The fail-open case remains a
  configured Guard path that no longer exists (a D10 residual). The thin Pi
  adapter replaces this load path.
- **Existing bug, fixed through the daemon (Taylor, 2026-12-06):** every
  profile can read worker-authority files, because they sit under `~/.pi`,
  which the built-in catalog grants as an installed read resource. Worker
  authority moves into the daemon's protected `state/` (M5, M9), with a test
  that an agent cannot read it. Every test uses a temporary HOME, store and socket
  directory.
- **Step 6, ticket redemption moves to M3 and M7 (Taylor, 2026-12-10):** M4
  built the half of step 6 that needs no daemon: `ExecSpec`, the core's
  `execSpecFor`, `guard-sbpl`, and `guard-exec`'s self-check and spec runner.
  The other half needed the protocol client and the session engine, so it
  landed with them: M3 built `guard-exec`'s protocol client, so that
  `guard-exec --ticket <t> --socket <absolute path>` redeems the ticket with
  `exec.redeem` and runs the returned spec. The adapter supplies the socket
  path, and `guard-exec` reads no `HOME` or environment override. M7 issues
  tickets from `call.begin` and enforces their single use, bindings and the
  ancestor check (phase-4-contracts.md, "Exec method").
- **M3 protocol changes (Taylor accepted the M3 plan, 2026-12-12):** the
  protocol gains `too_many_connections`, a connection error code for the
  request socket's cap, and `connectionErrorFrame`, the one builder of `error`
  frames (it refuses a code that does not close connections). `hello`'s
  `client.name` and `client.version` are capped at 256 characters. The
  `ticket_invalid` comment no longer says "malformed": a malformed ticket is
  refused by `exec.redeem`'s params schema as `invalid_message`.
- **M3 daemon layout (Taylor accepted the M3 plan, 2026-12-12):** the daemon is
  a top-level `daemon/` application, not a `*.lib`; what the Pi adapter must
  share (`modules/guardLayout.ts`, which derives every D26 path from the state
  root) lives in flat `modules/` files. dependency-cruiser enforces both
  directions: the daemon imports only the protocol and core public entries,
  `peerIdentity`, `policyHelpers`, `guardLayout` and typebox, and `modules/`
  never imports `daemon/`. `daemon.json` lists no socket paths for the same
  reason (contracts, "Layout").
- **M3 socket lifecycle (Taylor accepted the M3 plan, 2026-12-12):** the dev
  daemon (`integrationTests/support/devDaemon.ts`) is the real
  `daemon/main.ts` in a process whose env is an allowlist (`PATH` and a
  temporary `HOME`). Residuals: two daemons racing to start on one `run/` can
  unlink each other's socket (launchd's one-job-per-label and unique dev
  directories prevent it; only the live-socket refusal is tested), and any
  same-uid process can bind a socket path first (Phase 6's `_piguard`
  closes it). macOS also answers `ECONNREFUSED` for a Unix socket whose
  accept backlog is full, so a live but stalled daemon can look stale to a
  second starter, which then unlinks its socket. Documented only: there is
  no dev/ino re-check.
- **M3 `guard-exec` client (Taylor accepted the M3 plan, 2026-12-12):** the
  Rust `guard-client` crate is the daemon protocol client. Its codes are
  checked against the emitted protocol schemas, and its frame cap is
  checked against the real binary at exactly `maxFrameBytes` and one byte
  over. `npm run build:rust` installs the release `guard-exec` at
  `native/dist/guard-exec` (`modules/nativeArtifacts.ts`). Residuals:
  - `guard-exec` does not verify the daemon it connects to; any same-uid
    process that binds the socket path first can answer it. Phase 6
    (`_piguard`) adds the check, because the negative case cannot be
    tested before then.
  - The ticket is on `guard-exec`'s argv, so any same-uid process can read
    it with `ps`. Single use and the M7 bindings (session, call, ancestor
    check) limit what a copied ticket can redeem.
  - The real daemon cannot issue tickets yet, so the success path (a
    redeemed spec runs) is tested only against scripted servers: one in
    TypeScript built on `protocol.lib`'s codec, one in Rust in the cargo
    tests, both disclosed as test doubles. M7 adds the real
    daemon-to-`guard-exec` test.
  - The daemon's uid check has no negative test: every test process runs as
    the daemon's uid. A peer that execs between connect and `hello` is
    covered by the `guard-peer` crate test, not a daemon test.
- **What M5 and M7 fill in:** at M3 every method answered `not_implemented`
  and named its milestone. M5 builds `session.register`
  (store, audit, D18 root, lineage), the Guard-paths input, and the
  approver snapshot's `sessions` with the `session.added` and `session.ended`
  events. M7 builds the remaining adapter, exec and approver methods
  (`call.*`, `session.status`/`explain`/`prompt`/`openUi`, `posture.set`,
  `exec.redeem`, `ask.decide`) and fills `approver.snapshot`'s `asks` (done).
  A handler that rejects with a method
  error code is reported to its connection as `internal_error`, not as a
  connection error, so M7 handlers must resolve with failed responses.
- **M3 review (2026-12-12):** two independent reviewers (correctness and
  security; reuse, types and tests) reviewed the frozen M3 diff and
  cross-checked each other's findings. Both agreed on 18 fixes, including
  one critical: a failed socket check left the server listening on the
  unchecked socket. All 18 are fixed and both reviewers approved. Not
  pinned by a test: the handshake's shared deadline in `guard-client`
  (a local connect is too fast to tell one budget from two), and skipping
  the approver snapshot on a closing connection (not observable).
- **M5 review (2026-12-13):** two independent reviewers (correctness and
  security; reuse, types and tests) reviewed the frozen M5 diff
  (`06aa769..0224488`) and cross-checked each other's findings over three
  rounds.
  - _Critical, both fixed._ The store applied a commit before its audit
    record, so a failed audit write left the change applied and could delete
    the committed profile's prompt file. A failed audit write in the middle
    of a segment silently corrupted the next record.
  - _Other fixes._ A FIFO at a store, state or audit path hung the daemon. An
    unreadable store source could not be recovered through the API. A child
    could inherit a profile the store no longer defined. Some root errors
    came back as `internal_error`. Startup and shutdown cleanup broke when the
    audit write failed. Redaction could take quadratic time on long input.
    Guard-path protection was tested under one built-in profile, not all 13.
    Lost audit records went unreported across a restart (now
    `audit.closed` and `audit.unclean_end`).
  - _Simplifications._ One errno guard, one `permissionBits`, one
    private-file reader, and a compile-time check of the built-in catalog's
    keys.
  - _Outcome._ Both reviewers approved at the round-3 fixes. The residuals
    the review found are recorded below as "(M5 review)".
  - _Not pinned by a test._ `EPERM` from a session root. A root removed
    between `realpath` and `stat`. The uid check on audit segments, which
    needs another uid. A file swapped between listing and opening a segment
    or reopening one for append. A corrupt older segment during the epoch
    walk-back, which is safe by construction because each line is parsed on
    its own.
  - _Commit-message slip._ The body of 4200b54 swaps the spec labels S3 and
    S4. Later commit bodies correct it; history was not rewritten.

- **M5 decisions (M5 plan):**
  - _Store seam._ The three commit paths take an optional
    `ProfileSourceWriter`. The default is today's lockfile writer, so Pi is
    unchanged until M8; the daemon passes a durable single-writer one. Commits
    are synchronous end to end, so the daemon's single thread serializes them
    without a lock. The lockfile and force-write code stay until M8, because
    `extensions/guard.ts` still uses them.
  - _Store state (D31)._ `state/store.json` records the last committed or
    imported revision. Every use re-reads `profiles.jsonc` and compares. With
    no manifest and no file the store is first-run and serves
    `builtin:default`; a file without a manifest is an external edit.
  - _Registration inputs._ `daemon.json` has a required absolute `home`; the
    `harness` label selects a daemon-side mapping (only `pi`, which derives
    `<home>/.pi/agent`) so a client never supplies `agentDir`; `guardPaths`
    comes from the layout. `harness` and `harnessVersion` are capped at 256
    characters and `startupCwd` at 1024.
  - _Failure codes._ `session.register` fails with `session_already_registered`,
    `session_root_invalid`, `harness_unsupported`, `store_unavailable` or
    `lineage_unavailable`, besides `internal_error`; M7 adds
    `posture_not_permitted`.
  - _Session model._ A child gets its parent's profile and posture. A
    top-level session gets the directory-glob match, then the store default,
    and posture `null`. M7 lets a registration request a posture (below).
  - _Audit._ M5 writes lifecycle records only. A write failure fails the
    operation (`session.register` returns `internal_error` and creates no
    session); `session.ended` is the exception, because its session is
    already gone, so a failed write there is logged as `audit_failed`. The
    store takes its audit sink as optional so that a store opened over the
    daemon's files by something that is not the daemon (an operator tool, a
    test) does not open a second writer on the log. A backup restore is
    recorded as `store.restored`. The store's `store.committed`,
    `store.imported` and `store.restored` records are written ahead: a failed
    audit write applies nothing, and if the write of the files then fails,
    `state()` reports what happened. A lost record shows up at the next
    start: a healthy close writes `audit.closed`, and opening a log that
    does not end with it skips a seq and leads with `audit.unclean_end`, so
    a crash or a failed write is reported at the next start. One case is
    not: a run that reopens a cleanly closed segment and fails its first
    append with zero bytes written leaves the old `audit.closed` newest. The
    daemon still fails loudly there, because `daemon.started` is the first
    append and `startDaemon` rejects when it fails. Shutdown now waits for
    every connection's close before writing `daemon.stopped`, because Node
    reports a server closed before its sockets' close events run.
- **The store's failure is not sticky (orchestrator, M5):** the store's state
  is derived from the files on every use, so a failed store becomes usable
  again when an import or restore replaces the source, or when an outside fix
  makes the source match its manifest again. Nothing is held in memory that a
  restart would clear. The audit log records `store.failed` once when a
  failure is first seen and `store.recovered` when the store is usable again,
  however that happened.
- **Core fix found while building the store (2548d41):** a mutation of a
  profile file that does not exist yet edits a template, and the prepared
  commit took its revision from that template, while a writer compares the
  on-disk source. So the first commit on a fresh install failed with
  `ProfileConfigConflictError`, whether or not the caller passed the
  snapshot's revision, and a fresh install could not save any rule. The
  prepared commits now use the revision of what is on disk (absent for a
  missing file); the template stays only as the starting text. The revision
  of an absent source still equals that of an empty one; only the store's
  manifest tells them apart.
- **Lineage residual (D30, M5):** a session's parent is the nearest live
  session among its process's ancestors, walked from the identity the kernel
  gave at accept. A descendant whose parent has exited is reparented to
  launchd (a double fork), has no live session ancestor, and registers as
  top-level. A cooperative agent does not do this; a hostile one can. The
  lineage test named `registers a reparented descendant as top-level` (known
  residual) pins the behavior so a change is deliberate. The "launched by
  `guard-exec`" clause of D30 waits for tickets (M7). The `ancestry` walk is
  replaced by a test double in exactly one test, for `lineage_unavailable`,
  because the kernel races that make a real walk throw cannot be produced on
  demand.
- **D14's env-granted posture has no channel (M5, for M7):**
  `session.register` has no posture or environment field, and `posture.set allow`
  queues a Touch ID approval, so the daemon cannot honor `PI_GUARD_POSTURE`
  as D14 and step 4 describe. A top-level session registers with posture
  `null`. **Decided 2026-12-13 (Taylor):** `session.register` gains an
  optional posture field. The daemon honors `allow` only when the lineage it
  already walks shows no `guard-exec` ancestor; `deny` and `off` are always
  accepted. **Built in M7 (P-2), allow refused for now:** `session.register`
  takes an optional `posture` of `deny`, `allow` or `off`. `deny` and `off`
  apply, and a child gets the stricter of the requested posture and its
  parent's, so it never loosens its parent. The daemon cannot yet tell a
  `guard-exec` ancestor (guard-exec execs the command, so no executable-path
  check works), so `allow` fails with `posture_not_permitted` before
  anything is recorded, until `exec.redeem` records guard-exec-launched
  roots. The `session.registered` audit record carries the posture.
- **D23's floor (M5, landed in M7 step 1):** Guard's own paths were protected
  in the shipped catalog only, so a custom profile that extends no built-in
  left the state tree open. **Decided 2026-12-13 (Taylor):** an engine-level
  floor: allow is clamped to deny, or to ASK where the profile opts in under
  D23. **Built as deny-only.** `adoptPolicyConfig` prepends the Guard-path deny
  rules (`applyGuardFloor`) to every profile's `protectedPathRules` before
  path policies load. The prepend gives no precedence (on a tie the later rule
  wins); the guarantee at the gate is a containment clamp
  (`guardFloorDenial`, case- and NFC-insensitive on darwin) that decides
  before any rule is ranked. A profile's own protected-path allow or ask rule
  under a Guard path is dropped and reported in `/profile-warnings`. A
  `kernelUnenforcedProtectedPaths` waiver naming a Guard path is rejected.
  **Decided 2026-12-14 (Taylor, P-10):** Pi's grep tool is blocked in every
  profile (it runs `rg` in-process, outside the kernel sandbox, and forwards
  one caller glob that replaces Guard's exclusion); search goes through
  Bash + `rg`, where pi-guard appends `--iglob '!…'` exclusions after the
  caller's options, so caller globs cannot re-include a protected path. The
  grep caller-glob rule is deleted with it. **P-12:** no-shell sessions have
  no content search. There is no ASK opt-in
  field yet: no profile can opt in until the trusted-UI diff review of D23
  (M6/M8), so the opt-in lands with it. `translateSessionSandbox` also appends
  the Guard paths (and canonical forms) to both `readDenyRoots` and
  `writeDenyRoots` after translation, unconditionally, so a broad allow root
  or subagent scope cannot drop them. A protected read-allow that reaches a
  Guard root is skipped and reported as untranslated; the disclosed cost is
  the `.env.*` kernel read exceptions for sessions rooted at an ancestor of a
  Guard root (for example `/` or `$HOME`). The gate is the guarantee for
  Pi-native tools, except Pi's find (P-11, below). A sandbox of kind `none`
  has no kernel floor: recursive readers of an ancestor of a Guard root
  (`grep -r`, `tar`, `cp -r`) and `rg` from a case-variant _relative_ root are
  not floored there. With the sandbox on, the kernel is the guarantee. No
  profile can remove either layer. **P-11 (Taylor, 2026-12-14):** Pi's find
  stays allowed; the gate checks its `path`, not its `pattern`, and it runs
  `fd --hidden` in-process, so from an ancestor root it can list file names
  (not contents) under protected trees.
  **Deferred:** (1) on Linux, glob denies make sandboxed custom profiles
  unavailable, so the `<root>/**` protected rules are redundant in
  `translatePolicy`; (2) guard-hardening §8 (case variants) stays open for
  rules other than the floor, including a case fold in `patternBelow`, and
  whether `toLowerCase` is enough or full Unicode case folding (`ſ`, `ı`)
  is needed, which needs an APFS probe; (3) the pre-existing grep
  anchored-deny gap (P-8) is **resolved by deletion**: Pi's grep tool is
  blocked (P-10); (4) whether `search` stays a core operation kind now that
  Pi's grep is its only mapping and is blocked; (5) a profile `grep` rule is
  now inert, so surface that context as a future `/profile-warnings` notice;
  (6) Pi's find name-only exposure (P-11); revisit with the §8 work or if
  names become sensitive.
- **The daemon ignores `PI_CODING_AGENT_DIR` (M5 review, M7 blocker):** with
  it set, the credential deny `<agentDir>/auth.json` points at `~/.pi/agent`,
  and only the `**/.pi/agent/auth.json` glob covers the real directory. Before
  enforcement, a client-reported agent directory must become a deny-only
  input, or registration must be refused when it is not the default. A
  comment at `daemon/harnesses.ts` points here. **Decided 2026-12-13
  (Taylor):** the client reports its agent directory, and it may only add
  denies. The daemon keeps the default `~/.pi/agent` protections and also
  applies the credential and Guard denies under the reported directory.
  **Done (M7 prerequisites, P-1, P-4):** `session.register` takes an
  optional absolute `agentDir`; it becomes `RuntimeInputs.reportedAgentDirs`
  (resolved, deduplicated, and empty when it equals the derived or default
  directory). Only the adoption floor reads it, adding
  `<reported>/auth.json` denies per session, so it is `ignored` by the
  catalog key and costs no catalog build. It never feeds the
  installed-resource read allow (`<agentDir>/skills`), so a client cannot
  grant itself reads. "Guard denies under the reported directory" add
  nothing: Guard denies come from `guardPaths`, not the agent directory.
  FLAG for Taylor: confirm that reading.
  **Decided (Taylor, F11) and done:** the credential denies are absolute,
  not ranked. The adoption floor denies `auth.json` of `~/.pi/agent`, of
  `runtime.agentDir` and of each reported directory, spelled and
  canonical; the gate denies a credential file whenever the ranked rules
  do not (`credentialFloorRule`), the kernel translation skips a protected
  read allow that can match one, and a profile's own allow or ask naming
  one is dropped and listed by `/profile-warnings` as a credential. The
  profile still loads; shipped profiles decide and translate as before.
- **Per-root catalog build cost (M5 review; done in M4):** each new session
  root built a catalog (about 1.1 s) because `sessionRoot` was in the cache
  key and the catalog never reads it. Traced `profiles.lib`, `ruleSets.lib`
  and `protectedPaths`: they read only `home`, `agentDir` and `guardPaths`.
  `runtimeInputsKey` now keys on those; `runtimeInputCatalogUse` classifies
  every `RuntimeInputs` field as keyed or ignored, so a new input fails to
  compile until classified. `catalogCache.test.ts` pins that a differing
  `sessionRoot` shares the catalog and a differing `home`, `agentDir` or
  `guardPaths` does not.
- **Inherited posture is a copy (M5 review, for M7; done, F12):** a child
  takes its parent's posture at registration. A session's change is capped
  by every live ancestor's posture, and a tightening cascades in the same
  tick to every live descendant, including one whose intermediate parent
  ended (each session records its ancestor ids at registration): each
  becomes the stricter of its own and the new posture, audited
  (`posture.changed` with `cascadedFrom`), applied and reported. Loosening
  never cascades.
- **Closing connections (M5 review, for M7):** M5's handlers are
  synchronous, so a registration cannot race a close. M7's async handlers
  must refuse registration on a closing connection (`isClosing`).
- **An unreadable prompt file no longer ends a daemon session (M7, done):**
  `session.prompt` says in one fixed line that the file is unavailable, and
  the reason is logged by the daemon. Each engine host states its policy
  (`onPromptFileFailure`); Pi's still fails the section with the error.
  Approvers see it as `promptUnavailable` on the session view, sent when it
  changes. Decided (Taylor): a stored prompt copy that is changed, missing or
  unreadable disables that prompt file only; the store does not fail, because
  prompts are guidance and the rules still apply.
- **Prompt files are the store's own (M7 slice 3, done):** the daemon never
  opens a declared path. An import carries each prompt file's text, an
  approver reviews it (`store.reviewPrompt`), and `session.prompt` serves
  that copy from `store/prompts/<sha256>.md`, checked against its hash.
  `state/prompts.json` ties the copies to the current source and its backup,
  so a restore brings its own back and a rule save keeps them. One known gap:
  if a source already on disk is installed again with other prompt text, a
  crash or a failed undo can leave it with the new reviewed text. Pi still reads
  declared paths itself. Limits: an import with all its prompt text fits one
  frame, and a change to prompt text alone has no backup. For M6: the approver
  UI must show each added or changed prompt's text before it offers the
  commit, show a file's resolved path when it differs from the declared one,
  and mark non-ASCII characters in a declared path.
- **Prompt files written by authoring (M5 review, done in M7 slice 4):** the
  daemon's authoring methods give the text to the store, durable and audited,
  and never open or create a declared path. In Pi, until M8, the core's
  authoring commit still creates a missing prompt file at its declared path,
  neither durable nor audited.
- **Profiles over the entry limit (M7 slice 4 review):** the daemon does not
  open or edit a stored profile that declares more than `profileEntries`
  (`profile_not_editable`). It is changed by importing a source.
- **Self-check and denial reporting (B6, D32; M7 slice 5, done):** the daemon
  runs the self-check at start and refuses Bash until it passes, and
  `call.finish` reports what the kernel denied a run. The contracts are
  [Sandbox self-check](harness-agnostic-guard-server/phase-4-contracts.md#sandbox-self-check-b6)
  and [Denial reporting](harness-agnostic-guard-server/phase-4-contracts.md#denial-reporting-b6-d32).
  - For M8: the adapter must run the `guard-exec` the daemon checked, so both
    take the path from one owner. The installer puts it under the state root
    and writes `guardExecPath` in `daemon.json`; the config then requires the
    path to be there. The adapter sends `call.finish` after each run.
  - For M6: a control for `sandbox.check`, and the sandbox's status.
  - Known, in Pi until M8: Pi's monitor (`sandbox.lib/violations.ts`) accepts
    any process's log line and the first tag after a denial. A same-user
    process can forge a denial with `logger`, and a file name that holds a
    newline and another run's tag moves the denial to that run and hides it
    from its own. It does not escape the names it shows either. Only failure
    text is affected, never a decision. Delete Pi's monitor at M8; do not
    merge the two.
  - Known, in both monitors: a denial counts as noise (`isIncidentalDenial`)
    when a noise name is anywhere in its text, so a file name that holds one
    hides its own denial. The list is shared, so a fix changes Pi's output.
- **Slow policy loading (M7 slice 2 review; done):** over 90% of a load was
  TypeBox walking the schema for every rule, several times over, and nearly
  all of a linted one was comparing every rule with every other. `parseOrThrow`
  now uses a validator compiled once per schema object, and rules are grouped
  by key before they are compared. Taylor's own file went from about 1.25 s to
  under 0.1 s once warm. A file near every cap went from 4 to 5 s to under
  0.6 s, and with linting, as Pi loads it, from 33 to 83 s to under 0.5 s. In
  the daemon the slowest review measured, a draft of a profile at the caps,
  took 2.3 s, inside `handshakeTimeoutMs`. The daemon's one thread is still
  held for that long. The compiled check can miss an unknown own key on an
  object that inherits a required one. Parsed JSON has no such object, and
  otherwise the two checks agreed on 1.2 million altered profile values, and
  on 1.0 million real and altered values across 87 schemas (daemon, protocol,
  exec-spec and peer-identity ones included), gathered from a full test run
  that timed out part way and a run of 17 test files. Parsing each unsandboxed
  pattern once per load would save about 0.2 s at the caps, so it was not
  done, and `appendCustomToolRules` still lints because linting is now cheap.
  The load warning stops at a profile's first conflict and the session-start
  reminder counts without keeping them. `/profile-warnings` still builds one
  message per pair, so thousands of rules sharing one pattern can exhaust
  memory there.
- **Restore precondition (M5 review, done in M7):** `store.restore` takes an
  `expectedBackupRevision`, so a `.bak` changed since review is refused.
- **Store recovery and the backup (M5 review):** a source that cannot be read
  safely is renamed aside unread to `profiles.jsonc.unsafe-<time>-<id>` by an
  import or restore, and the backup is left as it is, as is a stale backup
  when no source exists, since after `source_missing` it can be the only
  copy. A second restore undoes the first only when a readable source was
  replaced.
- **A failed manifest write (M5 review):** if it fails after the source was
  replaced, the commit throws `ProfileSourceReplacedError` and the store is
  failed (`source_changed`, or `source_unmanaged` on a first commit). The
  prompt copies and index the change wrote are kept, because the source on
  disk references them.
- **Limits no test pins (M5):**
  - `session_root_invalid` is tested for a missing path, a file, a symlink
    loop (`ELOOP`) and a directory the daemon may not search (`EACCES`). Not
    tested: `ENAMETOOLONG`.
- **Other M5 residuals:** a client-claimed root is validated only as an
  existing directory (D18); any same-uid process can edit the store and its
  manifest together while the daemon is down, so detection catches accidents,
  not a determined agent; two daemons on one store have no lock, and
  exclusion rests on the live-socket refusal (an M3 residual); durability
  is best effort because Node's `fsync` on macOS does not flush the drive
  cache; and redaction is a pattern list, not a recognition of secrets, so
  M7's call records must keep their free-text fields few and marked.
- **What M6 and M7 consume from M5:**
  - _M6 (trusted UI):_ `approver.snapshot.sessions`, `session.added` and
    `session.ended` are the view-model inputs. The store's status (usable
    with its revision, or failed with its code) is on the wire too, built in
    M7: `approver.snapshot.store` and the `store.changed` event. So are
    `store.review`, `store.reviewProfile`, `store.import` and
    `store.restore` (M7 slice 2), and `store.reviewPrompt` with an import's
    prompt text (slice 3), and `profile.openDraft`, a draft's
    `store.review` and `profile.commit` (slice 4).
  - _Later, needs Taylor's decision:_ an edit outside the daemon that changes
    the source and the manifest together keeps the store usable. Approvers
    are sent the same `store.changed` as for the daemon's own commit, and no
    audit record is written. Telling them apart needs the store to remember
    the revision it last wrote, and a new audit kind or event field.
  - _M7 (session engine):_ `GuardStore.state()` and `verifiedSource()`; the
    engine builds each session's snapshot from the verified source with the
    session's own `RuntimeInputs`, and commits through
    `applyProfileAuthoringCommit`, `applyProfileRuleChanges` or
    `appendCustomToolRules` with the durable writer and a mandatory
    `expectedRevision`. The registry holds `sessionId`, `runtimeInputs`, the
    peer identity, `parentSessionId`, posture and revisions, which M7 uses
    for ceilings, the `exec.redeem` ancestor check and denying on disconnect;
    it adds the `guard-exec`-launched lineage clause. M7 also takes
    dispatch with connection services (`unbuiltMethods`), the audit `append`
    with the typed union to extend, `RuntimeInputs.guardPaths`, and the two
    open items above (the D14 channel and the D23 floor).
- **M4 review (2026-12-13):** two independent reviewers (correctness and
  security; reuse, types and tests) reviewed the frozen M4 diff
  (`7391e73..8345e655`) and cross-checked each other's findings. Neither found
  a critical issue or a change in enforced behavior.
  - _Fixes both agreed._ A test now pins the trustd relaxation itself (allow
    gets the line, deny does not), not only the two backends' agreement. A
    core test covers the subagent user-temp exception, with deny and ask
    retention and the negative case. Copied types are derived from their
    owners. `catalogCache.test.ts` is the single owner of the cache-key
    matrix. Stale comments and plan lines are corrected.
  - _Fixed:_ a scoped session that retained the user-temp root pushed the
    parent's `writeDenyRoots` onto the scoped translation's without
    de-duplicating, so `execSpecFor` refused the spec (`writeDenyRoots` must
    not have duplicate items). It failed closed and Pi's sandbox-runtime path
    accepted it. The repeats were the parent's protected-path secret globs
    inside the workspace (`<workspace>/**/*.key`, `*.jks`, `.aws/**`, and so
    on): the scope covers the workspace, so scoped translation kept them and
    the retention added them again. No allow root repeated. The retention now
    rebuilds both arrays with `normalizeRoots`, the de-dupe `translatePolicy`
    uses, so only exact repeats go; every deny still follows every allow, so
    the new order cannot change a Seatbelt decision. The
    `core: edge-user-temp (subagent scope)` oracle entry pins it on macOS, and
    a `coreSandboxSession.test.ts` case pins it without `sandbox-exec` (not
    yet run on Linux).
  - _Outcome._ Both reviewers approved the fixes at `b886ca15`.
  - _Not pinned by a test._ A Rust-side change to the trustd line's text,
    which comes from sandbox-runtime. The real `getconf` user-temp path in
    the core tests, which use a fixed Darwin-shaped path.
- **Left open (M4 review):**
  - Translation runs on a sandbox-cache hit, because the cache key comes from
    translation's own output. The cost is not measured. Revisit in M7.
  - The `/private/var` alias normalization has two owners
    (`core.lib/sandboxSession.ts` and `core.lib/sandboxPolicy.ts`). Merge them
    when the platform becomes an input.
  - The catalog builders' `runtime` should be typed as `Pick<RuntimeInputs,
keyed names>`, so a builder cannot read an input the key ignores.
  - `normalizeRoots(roots)`, newly exported for the de-dupe, still takes a
    positional argument. Give it a single object argument when its callers in
    `sandboxPolicy.ts` are next touched.
  - Two commit bodies are inaccurate and history is not rewritten. 377f2ac6
    (A3) says `coreSandboxSession.test.ts` "imports only the core entry"; it
    takes `translateSessionSandbox` and `execSpecFor` from the core entry and
    its fixtures (profiles, guard paths, runtime requirements) from their
    owners. 99691408 (A4) says "the workspace and its parent stay writable";
    the true claim is that the deny never closes the workspace or its parent,
    which `writeDenyRoots` equal to `[sibling]` already proves. No doc
    repeats either claim.
- **M7 step one, the in-process engine (2026-12-13, `38c5b133..5079f3a5`):**
  - _What moved._ The session logic left `extensions/guard.ts` (3,907 to
    about 2,570 lines) for `modules/engine.lib/`, which has no harness SDK,
    UI or transport. dependency-cruiser enforces that with an import
    allowlist. Pieces:
    - state and posture;
    - profile adoption and refresh;
    - the startup profile;
    - the sandbox port;
    - rule saving;
    - the Bash, path and custom-tool gates;
    - the call loop;
    - explain, the prompt section, `user_bash`;
    - the `createSessionEngine` factory.

    Pi talks to it through `SessionSurface`, `SessionHost`, `Approver`
    and `SandboxPort`. The Pi suites are unchanged: after every commit the
    full suite passed and the sorted test-name list was identical.
    `integrationTests/engine.test.ts` drives the engine without Pi.

  - _Review._ Two independent reviewers (security, design) found one
    behavior change and no enforcement regression. The prompt header's
    profile was read after the sandbox await instead of before. 882e622a
    fixes it, and its body corrects 27cc1438's "byte-identical" claim. The
    other agreed fixes (F2–F13) are behavior-neutral:
    - types derived from one owner (`ProfileName`, `Freshness`, the
      sandbox resolution types, now owned by the engine);
    - block reasons named once in `gateBlockReasons`;
    - leftovers removed and stranded comments moved;
    - `commitSnapshot`;
    - index exports;
    - a mutation-checked test that an aborted ASK rejects the call and
      closes the operation exactly once;
    - the engine test runs through the real sandbox port with only the
      kernel backend replaced.

    Both reviewers approved at `5079f3a5`.

  - _Accepted deviations._
    - The path memo is reset in a side `.then`; the Bash and custom memos
      are lazy.
    - The sandbox-status display, sandbox approvals, the editor session
      and custom-tool saving stay in guard.ts.
    - Tool dispatch stays in guard.ts as the `decide` callback.
    - The Pi adapter split was skipped: each piece closed over about ten
      adapter values.
    - F1 has no test, because pinning the order needs a sandbox probe held
      open under the lifecycle lock. Add it when the prompt's sandbox
      await moves into the engine.
    - `SessionEngineOptions` is not exported until it has a consumer.
  - _Next, before any daemon code, with its own two-reviewer and security
    pass._ The engine API, in this order:
    1. `engine.evaluateCall` owns dispatch;
    2. `start`/`shutdown` and a read-only `view()`;
    3. the active-profile helpers;
    4. a single-object API;
    5. stop exporting the gates;
    6. an optional observer;
    7. the engine test calls `evaluateCall`;
    8. revisit the adapter split.
  - _Deferred later._
    - The dead `cwd ??` fallbacks (17 sites).
    - Deleting `explainPiPermission`.
    - Unifying the refresh-failure reasons (user-visible).
    - Moving custom-tool saving into `ruleSaving`.
    - Narrowing `ProfileName`: it resolves to `string` until
      `PolicyConfig`'s `Names` generic reaches `SessionState`.
  - _Not pinned by a test._ The engine test does not cover:
    - the path and custom-tool gates;
    - `deriveAskCandidates` in the save path;
    - interactive-only paths;
    - an active sandbox (its profiles are `sandbox: false`);
    - the adapter's subagent scope, input injection and sandbox branches.
  - _Commit bodies, not rewritten._ 168ae168 says the `SandboxPort` and
    `SessionEngine` exports wait for the daemon adapter, but 452e76c2 added
    them for the test. 452e76c2 says the real `clearSandboxCaches` rules
    out the real port, and that the test uses all five new exports.
    5079f3a5 corrects all three claims. 5079f3a5 itself says "six other test
    files" use the backend override; the true count is seven, plus the
    shared support helper.
- **M7 engine API (2026-12-13/14, `f2f1dc5b..4aed4a0f`):**
  - _What moved._ guard.ts now drives the session through a single-object
    engine API:
    - `engine.evaluateCall` owns tool dispatch: the `__proto__` refusal,
      the input snapshot, the path, custom-tool and Bash gates, and the
      sandbox check. It returns `{ block: true, reason }` or
      `{ block: false, sandboxApproval? }`.
    - `start`, `shutdown`, and a read-only live `engine.view`. Only
      engine code writes the session state.
    - `promptSection({ surface })`, `explain`, `isUserOwnedProfile`, and
      one implicit-ASK helper.
    - Single-object arguments everywhere except the type predicates
      (`isSandboxOverride`, `isRestartOperation`). The Series 4 sweep
      searched only `const`/`function` declarations and missed the
      `selectionIntent.message` callback; review caught it. A future sweep
      should also search function-typed members (`\w+\??: \(\w+: [^{]`,
      `^\s*\w+\(\w+: [^{]`). These patterns find candidates, not defects:
      check each hit by hand, since a parameter typed as a named object
      (`ask(request: AskRequest)`) is already compliant. Both are
      single-line, so they miss a parameter list that starts on the line
      after a lone `(`.
    - An optional observer, still read dynamically.
    - `gateBash` and `evaluateToolCall` are no longer exported.

    `integrationTests/engine.test.ts` drives every verdict through
    `evaluateCall`: shell ASK, path ASK, guard-path deny, custom-tool
    save offers, implicit-ASK denies, sandbox `on`/`off` approvals, the
    revision re-read after the sandbox resolve, and the adapter's rewrite
    refusal. Every new test was mutation-checked. Apart from added tests,
    the Pi suites and the sorted test-name list are unchanged.

  - _Behavior changes, each accepted._
    - D-5: the `__proto__` refusal blocks one microtask later. Only the
      block path changes; nothing is read before it.
    - D-11: the prompt section takes one extra await hop. This is not an
      enforcement path.
    - `sandboxApprovals.set` now runs after `evaluateCall` returns. If the
      approver's `close()` throws, no approval is recorded (before, one
      already was). This is stricter.
    - 75f57be5: `activateProfile` rejects a name the adopted config does
      not define, inside the activation queue. Before, the name was set
      and the next status refresh threw a `TypeError`. Pi validates
      first, so its behavior is unchanged except in a refresh race, where
      the activation now rejects cleanly instead of leaving a missing
      profile active and throwing a `TypeError`. This matters for daemon
      hosts, which may not check first.
    - 4c5bba77: for a worker's human selection, the configuration error
      is checked before the name, so a broken configuration reports
      itself instead of "does not define it". Pi cannot reach this: its
      callers refresh first and stop on a broken configuration.
  - _D-14, the adapter split._ Skipped again. The Bash override uses
    fifteen values defined in the extension factory directly; counting
    what its helpers use too, seven helpers used only by the override
    would move with it: `packageBashTool`,
    `isBashToolResult`, `sandboxUnavailableResult`,
    `executeBashWithExitCode`, `appendBashOutput`,
    `withSandboxDenialHints` and `ensureBashToolOwnership`. The extracted
    module would still close over eleven values plus `pi`:
    `packageBashOwnershipMarker`, `sandboxApprovals`, `isBashToolOwned`,
    `refreshOrPreserveConfiguration`, `surfaceOf`,
    `configurationErrorReason`, `startupCwd`, `view`,
    `effectiveSandboxProfile`, `resolveActiveSandbox` and `runtime`. The
    limit is 5. It should move once the `exec.redeem` contract replaces
    the approval map (D-4).
  - _Review._ Two reviewers (security, design) approved Series 1–3 and
    their fixes. Series 4 (`375f51e8..97e2c238`) came back security
    APPROVE, design REQUEST_CHANGES; both approved the fixes in
    `d1f2dd51`. Series 5–7 (`97e2c238..63575b4b`) came back
    REQUEST_CHANGES from both, with no production defect; the agreed
    fixes are `4c5bba77`, `b7b79c19` and `20c758f7`, which both
    reviewers approved.
  - _Decided (Taylor, D-4) and done._ A sandbox approval now carries the
    profile whose policy decided it, read with that policy before the
    sandbox resolve. The Pi executor refuses an approval whose profile is
    not the active one, through the existing stale-approval results; one
    helper in `guard.ts` now does both redeem comparisons. This closes
    both gaps: a mid-resolve refresh that moves the session to another
    profile, and a `/profile-select` between `tool_call` and `execute`,
    which keeps the revision. The daemon needed no change: it runs no
    `sandbox: "off"` approval, never calls `activateProfile`, and
    `beginCall` refuses a call whose policy or posture revision moved.
  - _Done (D-a, D-b)._ The prompt section's prompt-file label names the
    profile captured before the sandbox resolve, like its header.
    `/profile-edit` reads the active definition only when
    `isUserOwnedProfile` holds; no test, because the active profile is
    always an own key of the adopted config, so the old lookup cannot
    reach an inherited key.
  - _Deferred._
    - Making the guard-path deny test compare the whole reason needs a
      `messages.ts` export used only by the test.
    - Not exported until a host needs them: `SessionView`,
      `ExplainRequest`, `SessionEngineOptions`.
    - `DeepReadonly` for the view's nested config objects.
  - _Not pinned by a test, or unverified._
    - Whether Pi blocks a tool whose `tool_call` handler rejects (the
      fail-closed path for every engine throw).
    - That `start` throws before boundary A on a startup error (review
      only).
    - Interactive-only paths, the adapter's subagent scope, input
      injection, and the Bash tool's execute-time redemption. These are
      covered only through Pi in `guard.test.ts`.
    - That the engine reads observer members when they fire. Pi's
      forwarder has fixed members that delegate on every call, so an
      engine that captured its members at construction would fail no
      test. (Holding the object itself is intended.)
      The 3e853588 mutation only tested capture on the adapter side.
      Review only.
    - That `activateProfile`'s name check stays ahead of the worker
      authority write. No test drives a worker binding with an undefined
      profile. Review only.
    - Resolved: after an external profile edit and a refresh, the B1
      test re-selected the default profile. The cause was the selection
      fallback (`subagentProfile ?? directory glob ??
persistedSessionProfile ?? defaultProfile`) and the test surface's
      history, which dropped appends. Pi keeps its history, so this was
      the fixture, not Pi. `4c5bba77` gives the test a history that keeps
      its appends and asserts the profile stays active.

### Phase 5 — Claude Code and Codex CLI adapters (cooperative)

1. **Rust hook shim:** validates the host payload against the host schema,
   forwards it over the socket, and denies on any error. Its deadline sits below
   the host timeout (D19).
2. **Claude Code adapter:** `guard install` writes user-level (non-managed)
   hooks (D2). Native tools map to operations with path annotations. Bash is
   rewritten to `guard-exec` through `updatedInput` if Phase 1 confirmed it.
   SessionStart registers the session; prompt content goes through additional
   context. Hooks return only allow or deny. Bash is contained or denied
   (P1, P4): `guard install`, SessionStart, and `guard doctor` deny Bash with
   the reason when another Bash-matching hook exists or
   `allowUnsandboxedCommands: false` blocks the rewrite, and PostToolUse ends
   the session when it detects an overridden rewrite. SessionStart and
   `guard doctor` preflight workspace settings: settings that disable hooks or
   re-enable blocked items mark the session uncertified, and a project
   `.mcp.json` launch is audited and offered as a load rule (P2).
3. **Child launches (D10):** Bash policy treats harness launches as child
   launches and denies hook-disabling flags and env. `guard run` provides the
   optional hardened entry: for Claude, `--setting-sources ""`, Guard's
   `--settings` (`disableAllHooks: false`, `deniedMcpServers`,
   `allowUnsandboxedCommands` forced on), and `--strict-mcp-config` (P1, P2,
   P4); for Codex, the equivalents.
4. **Codex adapter:** the same shape. If B1 holds, build it but mark it "not
   certified".
5. **Shared conformance suite:** extract harness-independent scenarios from the
   Pi acceptance suite and run them through Pi, Claude Code, and Codex drivers,
   with host-specific tests alongside.
6. **Per-adapter host-contract suites:** each adapter package owns a suite
   built from its Phase 1 probes and `probes/results/<harness>/expected.json`
   (Claude Code: `run_hook_probes.sh`, `run_load_probes.sh`; Codex: the
   `00`–`60` scripts and fake Responses API). Each drives the real harness
   binary through that adapter's boundary with a scripted local model and
   asserts the host behaviors the adapter relies on (`relied`) and the known
   gaps (`residual`), keyed by harness version. A changed outcome fails the
   suite, so a harness upgrade that changes a baseline assumption is caught
   before it is certified.
7. **MCP server containment (D7, D15):** Guard starts each local (stdio) MCP
   server through `guard-exec`, using the MCP config Guard owns (`guard run`,
   `--strict-mcp-config`). The server process runs in a sandbox derived from
   the profile: writable roots and scope, protected paths, and network. It is
   fixed at launch, so a profile change restarts the server rather than
   widening it in place. Under `guard run`, this is the hard floor under
   best-effort path annotations, covering paths a call omits and the tool's
   own defaults. In a plain session the workspace's own `.mcp.json` servers
   start before Guard can wrap them (P2), so they are not contained; their
   calls are still gated as custom tools. Remote (HTTP) servers get network
   policy only; in-process extension tools and harness built-ins stay
   outside it (whole-harness containment is D5, after v1).

**Gate:** conformance passes through each real host boundary. Anything that
cannot meet a guarantee is recorded as "not certified" (D9).

### Phase 6 — guarded milestone: service UID, protected install, certification

1. **Distribution (D11):** a Homebrew formula (CLI, daemon) and cask (UI).
   `sudo guard install` creates `_piguard`, copies a pinned build with bundled,
   checksum-verified Node into a root-owned versions directory, installs the
   LaunchDaemon and socket ownership, and writes hooks. Upgrade, uninstall, and
   recovery are tested.
2. **UI integrity (D3, D12):** the UI is signed with hardened runtime (ad-hoc is
   acceptable), its cdhash is pinned at install, and the admin socket checks it.
3. **State move:** store, authority state, and audit move under the service UID.
   Guard paths in `setup.sh` and `setup-personal.sh` stop linking into the
   repository.
4. **Certification (D9, D10):** per harness and version, real host probes show a
   denied operation has no effect, an allowed operation is contained, tampering
   cannot gain authority, and outages fail closed. That adapter's host-contract
   suite passing for the exact version is the gate for adding the version to
   the certified list; a failure decertifies only that harness. Unlisted
   versions run labelled uncertified.
5. **Residuals:** document T8 and B5, the D10 residuals (a workspace that
   disables hooks outright; `pi` without the Guard package or with a missing
   configured Guard path; a trusted project extension owning a governed tool
   in a plain Pi session), and the desktop-app status from B4.

**Gate per integration:** the certification evidence above, recorded per
version. A policy-only adapter is never labelled guarded.

### Phase 7 — migration, release, and retirement

- Provide user-reviewed migration of current profiles into the versioned store
  (D22), prompt references, startup selection, worker choices, and any
  deprecated fallback settings, with backup, validation, conflict handling, and
  documented recovery.
- Publish a compatibility table: commands, env overrides (postures,
  `PI_GUARD_PROFILE_CONFIG`), direct JSONC edits, UI flows, package
  exports/launcher preflight, the already-landed `alternatives` removal, and the
  setup links replaced by the protected install.
- Document service startup, health, request attribution, cancellation, parent
  elevations, supported versions, coverage limits, upgrades, and uninstall.
- Roll back only through user-controlled recovery that keeps enforcement; never
  revert automatically to an unguarded path.
- Remove in-process mutation/authority paths and differential seams only after
  replacement coverage owns every behavior in the audit matrix.
- Reconcile the related plans so none prescribes a conflicting authority path.

**Release gate:** all scoped integrations pass certification; migration and
recovery are tested in disposable environments; limitations and blockers are
explicit. Pi-only progress may ship as a scoped milestone.

## Regression and verification strategy

### Preserve the Pi suite and reuse its behavioral contracts

Existing behavioral Pi tests become the Pi adapter acceptance suite and must pass
against the final daemon-backed implementation. Extract harness-independent
scenarios incrementally into one shared conformance suite executed through each
supported harness's real adapter boundary. Do not replace the existing suite with
a new suite that only validates the new implementation, or duplicate policy
expectations in separately copied test files.

Each harness-specific driver starts a guarded session, submits operations through
the actual host boundary, supplies user decisions through the trusted UI test
boundary, and observes results and side effects. Validate native payloads against
the corresponding host contract so a common fake cannot conceal broken wiring.
Share scenarios/assertions, not a fake host that bypasses production dispatch.

Use the Phase 0 coverage matrix to track each test's eventual owner: shared
conformance, Pi-specific adapter behavior, core contract/complex logic, or an
explicitly justified replacement. Keep host-specific tests for every adapter and
separate CLI/app certification. Any intentional security change to an old expected
outcome requires an explicit rationale and replacement acceptance coverage.

### Complementary verification layers

Use three complementary layers:

1. **Shared contract tests:** independent behavior expectations through public
   policy/service boundaries, with validated realistic configuration and inputs.
2. **Real daemon/adapter process tests:** temporary HOME/config/store, authenticated
   IPC, process restarts, deterministic fake external services, real wiring, and
   observed filesystem/network/process effects. Do not mock the evaluator/store
   that the test is supposed to verify.
3. **Real host/OS certification:** version-pinned CLI/app probes and macOS sandbox,
   tamper, approval-channel, and lifecycle checks. CI must distinguish unsupported
   platform coverage from a pass; required macOS release checks cannot be skipped.

The matrix must include allow/ask/deny, rule saving from ASK and audit, ASK
expiry during rule review, protected paths and symlinks, search/input
rewriting, shell compounds/operands, direct/nested/parallel calls, stale approvals,
profile changes during execution, cross-session identity, forged/replayed grants,
parent ceilings/elevation, host permission modes and allow rules, agent edits
to Guard source and linked configuration, alternate launches, UI automation attempts, daemon
kill/disconnect/restart, malformed protocol, hook conflicts/skipping, sandbox
unavailability, network egress, descendant containment, migration, and recovery.

Do not use real credentials, model API calls, production profiles, or the user's
running app sessions in automated tests. Keep low-level tests for genuinely complex
logic, not as substitutes for verifying production dispatch boundaries.

### Existing commands

From `home/.pi/agent/packages/pi-guard/`:

```sh
npm ci
npm test
npm pack --dry-run
```

`npm test` currently includes `check:all` via `pretest` (SDK, types, lint,
dependencies, unused code, generated profile schema, formatting). During small
changes use the narrowest relevant Vitest suite plus affected static checks;
run the full command at phase gates. Check packaging after moving public files.

From `home/.pi/agent/packages/pi-guard-subagents/`, run its actual package checks
and `npm test` whenever startup/worker/authority contracts change. Verify affected
repository launcher/setup tests as identified in Phase 0. New service/UI/adapter
packages must expose reproducible verification commands and be wired into lifecycle
checks; do not leave their tests outside the normal verification path.

Freeze implementation changes for phase-gate review. Use two independent read-only
reviewers in parallel under the review-policy skill, reconcile both sets of
findings, and rerun affected verification before declaring that gate complete.

## Decision register

Every open choice that needs the user, in one place. Phase documents keep the
analysis and refer back here by ID. A decided entry records the choice, date, and
rationale, and the plan text is updated to match. Blockers (B-) need a probe
result or a scope decision rather than a preference.

### Authority, deployment, and UI

Detail: [threat model § Decisions for the user](harness-agnostic-guard-server/phase-1-threat-model-ui-deployment.md#decisions-for-the-user).

| ID  | Question                                                                                                               | Current recommendation                                              | Status                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| --- | ---------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| D1  | Authority principal: dedicated service UID + LaunchDaemon, or user-level service                                       | Dedicated service UID (`_piguard`) + LaunchDaemon                   | **Decided 2026-11-06:** staged. First milestone runs the daemon as a user LaunchAgent, explicitly labelled cooperative (not guarded: same-UID processes can kill, replace, or impersonate it). Move to the service UID + LaunchDaemon before any containment or "guarded" claim. Design daemon state, IPC, and install layout so the move changes the principal, not the protocol.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| D2  | Approve admin-authorized install/upgrade; reliance on Claude managed settings                                          | —                                                                   | **Decided 2026-11-06:** no IT-owned files are involved (no `/Library/Application Support/ClaudeCode` or `/etc/codex` exists; the org's Claude settings are server-managed, not JumpCloud files). Do not rely on Claude managed-settings files. Claude is wired through non-managed hooks (launcher optional, D10), accepting weaker hook protection (agent-reachable settings sources, `disableAllHooks`) until B2 is known. Admin-password installs at the UID milestone are the user's own approval; an IT heads-up is optional. Codex managed config is not org-controlled and stays an option (not yet decided).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| D3  | Signing identity: Developer ID, Personal Team, or no Secure Enclave                                                    | Architecture assumes Secure Enclave-capable signing                 | **Decided 2026-11-06:** no Secure Enclave key. The trusted UI performs LocalAuthentication (Touch ID) and reports the result; the daemon trusts it only from a verified UI peer. UI process integrity therefore carries the approval guarantee: the UI is installed root-owned, signed with hardened runtime (ad-hoc signing is acceptable), and the daemon checks the peer's audit token against a code identity (cdhash) pinned at install. Residual risk to record: a compromised or substituted UI process can forge approvals; same-UID automation of the UI's buttons is still blocked only by requiring a fresh Touch ID per decision.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| D4  | Presence fallback: Touch ID only, `.userPresence`, or Watch                                                            | —                                                                   | **Decided 2026-11-06:** Touch ID only on the local machine; with no Touch ID available, ASKs can only be denied. Not v1, but plan for it: a companion iPhone app for remote approvals (for example when running remote sessions). Keep the daemon's approval channel an interface (request → presence-verified decision from a verified approver) so a second approver can be added without reworking approval binding.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| D5  | Outer whole-harness Seatbelt ceiling                                                                                   | Deferred                                                            | **Decided 2026-11-06:** no outer ceiling in v1; per-call protection only. Bash runs through `guard-exec` under a per-command Seatbelt profile that kernel-denies writes to Guard paths. In-process native tools are covered by hook path policy, with Guard paths as protected paths. Residual risks recorded: T8 (check-then-write symlink races) and T13 (in-process extension/plugin code). Revisit after v1. Keeping protection per call also lets a deliberately chosen profile permit Guard edits, never by accident; scope in D23.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| D6  | Sessions started without registration: deny all until a profile is picked, or a minimal ceiling                        | —                                                                   | **Decided 2026-11-06:** a session the daemon did not launch gets the default pi-guard already supports: the startup-directory choices and the default profile declared in `profiles.jsonc`, read from the daemon-owned store (so changing them follows D23 and the trusted-UI commit path). Do not add a second default mechanism. If no default applies, every tool is denied until the user picks a profile for that session in the trusted UI with Touch ID. The session's own claims (env, cwd, flags) never select the profile.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| D7  | Certified load set: which extensions, plugins, MCP servers may load                                                    | —                                                                   | **Decided 2026-11-06:** split by whether Guard sees a tool call. Plugin and MCP tool calls follow the custom-tool model: implicit ASK by default plus saved allow/deny rules (detail in D15). Code that runs outside tool calls (Pi extensions, MCP server processes, plugin hooks/monitors, and any computer-use path that bypasses pre-tool hooks) is ASK at load time in the trusted UI, rememberable as allow/deny rules keyed by name plus content hash, so a changed package asks again. Where a harness cannot block a load, that component is unavailable in guarded mode. Phase 1 probes, per harness, how a load can be blocked (launcher flags, config overrides). Inventory at decision time: Pi has 6 packages and 4 extensions, all repository code; Claude Code has no plugins or MCP; Codex has 13 plugins (including browser and computer use) and 3 MCP servers (`node_repl`, `computer-use`, `lightcast`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| D8  | UI shell                                                                                                               | SwiftUI, or Swift hosting a bundled WKWebView                       | **Decided 2026-11-06:** Tauri (Rust shell, TypeScript views rendering daemon view models; bundled assets, no network listener). Signed with hardened runtime and verified by the daemon per D3. Needs a small custom macOS plugin for LocalAuthentication (the official biometric plugin is mobile-only) and a non-activating panel plugin. Testing: views with Vitest and browser Playwright against realistic daemon view models; macOS end-to-end is a thin smoke test, since `tauri-driver` WebDriver does not cover macOS (verify at implementation time). Chosen for portability of the UI to other OSes and reuse of the views by the future iOS approver (D4); the presence and peer-verification layer stays per OS.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| D9  | Scope if blockers hold (for example Pi + Claude CLI first)                                                             | —                                                                   | **Decided 2026-11-06:** certify each harness and app independently. Pi goes first; Claude Code CLI and Codex CLI follow as each passes. A harness that cannot meet a guarantee is marked "not certified": guarded sessions refuse to start under it, and it is never labelled guarded. Multi-harness work continues around a blocked harness rather than pausing.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| D10 | Controlled launcher: required for Pi, optional for CLIs; version allowlist and profile-confirmation UX                 | Required for Pi                                                     | **Decided 2026-11-06:** installed Guard hooks (the Pi package for Pi) are the normal entry for every harness; no launcher is required. Child sessions are bound to their parent's ceiling through `guard-exec` process ancestry, never through env or the D6 default. Bash policy treats harness launches as child launches and denies hook-disabling flags and env (Claude `--bare`, `--safe-mode`, `--setting-sources`, `CLAUDE_CODE_SIMPLE`, `CLAUDE_CODE_SAFE_MODE`; Codex `--disable hooks`, `--dangerously-bypass-hook-trust`, and equivalents found by probes). `guard run <harness>` is optional hardening that pins settings sources and strips disabling flags and env. Recorded residuals: a user-started session whose project config disables hooks (for example `disableAllHooks` in a cloned repo's settings) is silently unguarded, and so is `pi` started without the Guard package. **Updated 2026-11-09 (Taylor, P1, P2, P5):** also recorded, a missing configured Guard path starts silently (`guard doctor` warns), and in a plain Pi session a trusted project extension can own a governed tool, which is then gated as a custom tool. Workspace settings that re-enable blocked items now make the session uncertified (P2), and other Bash-matching hooks make Bash calls deny (P1). Unknown harness versions run with normal hook policy but are labelled uncertified until the version passes certification and is added in the trusted UI. |
| D11 | Install tooling and runtime: `guard build` + `sudo guard install` vs signed `.pkg`; checksum-verified Node vs Node SEA | —                                                                   | **Decided 2026-11-06:** distribute through Homebrew: a formula for the CLI and daemon, a cask for the Tauri UI. Because the Homebrew prefix is user-owned (agent-writable), brew is only the distribution channel. At the service-UID milestone, a privileged `guard install` copies a pinned build into a root-owned versions directory and writes the launchd job and hooks. From source, `guard build` produces the same artifact. Language: the policy core and daemon stay TypeScript (extracted, not rewritten) and run on a checksum-verified, bundled, pinned Node inside the install, never the user's Node, nvm, or `NODE_OPTIONS`. Per-call hook shims (forward the payload to the daemon, deny on any error) and the Tauri shell are Rust. A later Rust port of the core may be considered once the conformance suite can check it.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| D12 | Admin/UI channel: Unix socket vs XPC                                                                                   | Socket implied                                                      | **Decided 2026-11-06:** daemon-owned Unix domain sockets. The kernel identifies every connection (peer uid/pid and audit token); claims in messages never do. The admin/UI channel also requires the peer's code identity to match the cdhash pinned at install (D3). Request and admin traffic use separate sockets or separately authorized channels. No XPC.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| D13 | Privileged helper                                                                                                      | None unless a probe shows the daemon must rewrite root-owned config | **Decided 2026-11-06:** none. Root is used only by the user-run `guard install`/upgrade/uninstall. D2 removes the main reason for one (rewriting root-owned managed settings).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |

### Policy semantics

| ID  | Question                                                                                                                                                                                                                              | Current recommendation                                                                                                                                                                                       | Status                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| D14 | Postures in guarded mode: does `allow` exist; who may set it (env, `/posture`, trusted UI); is it inherited by children; does it apply without a UI; same for `transform:allow-asks`                                                  | `deny` accepted from any source (it only narrows); `allow` only as a trusted-UI session attribute with presence, never from env, never inherited without approval; posture revision part of approval binding | **Decided 2026-11-06:** keep postures and close the escalation paths. `deny` is accepted from any source, since it only narrows. `allow` is honored from `PI_GUARD_POSTURE` only for top-level sessions the user started (not descendants of `guard-exec`). `/posture allow` during a session needs Touch ID in the trusted UI; `/posture deny` and `off` apply immediately. Children get at most the parent's posture, through `guard-exec` ancestry, never through env; the launcher's env forwarding is replaced. Posture revision stays part of approval binding. `transform:allow-asks` is profile content and follows D23.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| D15 | Unmapped tools: implicit ASK acceptable for custom/MCP tools? Unmapped _native_ tools (for example `powershell`, `tool_search`) hard-unavailable and immune to posture/transforms? Outer-codemode allow acceptable as shipped policy? | Implicit ASK for mapped custom/MCP tools; unmapped native tools unavailable                                                                                                                                  | **Decided 2026-11-06:** unmapped native tools get implicit ASK, like custom tools, with escaped arguments and argument-matching rules. Policy can annotate any tool's arguments, native or custom/MCP, as `readPath` or `writePath` (by argument key), so path rules and protected-path rules apply to those values exactly as for Pi's built-in path tools. Annotations come from shipped adapter mappings or user-authored profile content (D23), never from a tool's own description. A tool with no path annotation gets no path protection; the ASK shows that so it is visible. Implicit ASK may resolve through posture and transforms (D14). Shipped `ruleset:codemode` stays: the outer call is allowed and nested calls are gated individually. **Updated 2026-12-04 (Taylor):** annotations are best-effort; they check only the paths a call passes. An omitted or `null` argument means the tool's own default, which the agent cannot choose, so no path rule runs and the ASK and `/permissions explain` name it; any other non-string value (including `null` inside an array) denies. The hard floor for a tool's own defaults is containment: under `guard run`, local MCP servers start through `guard-exec` (Phase 5); in a plain session a workspace `.mcp.json` server is not contained (P2 residual); in-process extension tools are trusted code checked at load (D7). |
| D16 | May a rule saved during an ASK allow that same call (Pi does today), or only later evaluations?                                                                                                                                       | —                                                                                                                                                                                                            | **Decided 2026-11-06:** the same call may proceed, as today. After a committed save, the daemon re-evaluates the call as a fresh decision under the new revision, still bound to the live, uncancelled call. If the call timed out or was cancelled first, it stays denied and the rule applies only to later calls.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| D17 | `PI_GUARD_PROFILE_CONFIG` and other config-path selection: test-only, trusted-launch only, or removed                                                                                                                                 | —                                                                                                                                                                                                            | **Decided 2026-11-06:** the guarded daemon reads its store location only from its protected install config. `PI_GUARD_PROFILE_CONFIG` keeps working for disposable, non-authoritative dev/test daemons, so existing test isolation stays. A guarded daemon ignores it and reports it in diagnostics.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| D18 | Session root: derived from the trusted launch vs `ctx.cwd`; relation to the Git plan's immutable startup workspace                                                                                                                    | Daemon-established root from the trusted launch                                                                                                                                                              | **Decided 2026-11-06:** the root is the working directory the harness reports at session start (Pi's startup cwd; the Claude/Codex session-start cwd). It is fixed for the session; later `cd` or cwd changes do not move it. This matches today's Pi semantics and the Git plan's immutable startup workspace. A child session gets its own startup root but stays under the parent's ceiling. **Clarified 2026-11-09 (Taylor), after probe P8:** "fixed" means per launch. Each launch's SessionStart (`startup`, or `resume` from a new directory) sets the root from the `cwd` it reports, with no extra pinning across resumes; the per-call `cwd` only resolves a command's relative operands. A resume started from agent Bash is a child launch, identified by process ancestry (D12), not by `session_id` (which a resume keeps), so it stays under the parent's ceiling (D10) and cannot widen the root. `clear`/`compact` SessionStart does not set the root until probed.                                                                                                                                                                                                                                                                                                                                                                                                          |
| D19 | Who imposes ASK expiry: daemon or adapter                                                                                                                                                                                             | —                                                                                                                                                                                                            | **Decided 2026-11-06:** the adapter owns expiry, since it knows its host's hook timeout. The shim or adapter sets its deadline below the host timeout, denies locally on expiry or daemon silence, and sends the daemon a cancel. The daemon has no expiry policy of its own. It treats a cancel, or a dropped adapter connection, as a deny for that call, and a later approval can never apply to a cancelled call. Pi, which has no host timeout, keeps today's behavior: it waits until the ASK is answered or the call is cancelled.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| D20 | Is a human worker-profile selection that widens a profile an approved elevation?                                                                                                                                                      | —                                                                                                                                                                                                            | **Decided 2026-11-06:** yes, when the selection is made in the trusted UI. A worker selection within the parent's ceiling needs no prompt. One that widens it is an elevation: the trusted UI shows the effective widening and requires Touch ID, and that is the approval. A selection made only in Pi's TUI cannot widen.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| D23 | Which Guard files may a deliberately chosen profile let an agent edit: Guard source in this repository only, or also live authority (installed daemon/adapters, live policy, prompt content, hook config)?                            | Source only; live authority changes only through the trusted UI and install path                                                                                                                             | **Decided 2026-11-06:** Guard source is not a Guard path; only normal profile rules govern it (Guard will ship as a portable CLI/package, so most users won't have source). Live policy and prompt content: agent edits are denied by default, and a profile may explicitly raise them to ASK, never allow. Each edit is shown in the trusted UI as a daemon-validated effective diff, needs Touch ID, and is committed by the daemon (never a raw file write). Postures and allow-ASK transforms cannot auto-approve these. Agents can never switch the active profile. Installed daemon, adapters, and hook config are not editable through any profile. The invariant becomes "unintentional Guard policy changes are prevented", not "agents can never change policy".                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |

### Storage

Detail: [Pi and storage § B](harness-agnostic-guard-server/phase-1-pi-and-storage.md#b-storage-decision).

| ID  | Question                                                                                                                                        | Current recommendation                                                                                        | Status                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| D21 | SQLite in v1                                                                                                                                    | No: daemon-owned JSONC, `fsync` + one backup generation, drop cross-process lock and force-write, JSONL audit | **Decided 2026-11-06:** no SQLite in v1. Profiles stay comment-preserving JSONC, owned by the daemon (not repo-linked), reusing today's commit, validation, and revision code, plus file/directory `fsync` and one backup generation per commit. The cross-process lock and force-write are dropped, since the daemon is the only writer. Authority state goes in versioned daemon state files. Pending requests are held in memory and denied on restart. Audit is bounded, redacted JSONL. SQLite is revisited only on a concrete trigger (see the storage section). |
| D22 | Profile schema versioning and migration: add a version field and migrations, or keep "fail closed and re-author" (the `alternatives` precedent) | —                                                                                                             | **Decided 2026-11-06:** add a schema version to the store. Each breaking change ships a migration that the daemon proposes as a reviewed diff in the trusted UI, after taking a backup. Unknown or future versions fail closed with a diagnostic.                                                                                                                                                                                                                                                                                                                      |

### Blockers and required probes

Detail: [threat model § Blockers](harness-agnostic-guard-server/phase-1-threat-model-ui-deployment.md#blockers-and-required-probes).

| ID  | Blocker                                                             | Needed                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| --- | ------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| B1  | Codex hook errors/timeouts fail open                                | Probe (`probes/codex/10-*`, `20-*`); then certify-blocked vs exception (the plan forbids exceptions) **Confirmed by probe 2026-11-06:** timeouts, killed or terminated hooks, exit 1, invalid JSON, `continue:false`, `ask`, and deny without a reason all let the call run in Codex CLI 0.162.0-alpha.17.2, with no fail-closed option. Codex CLI and app are "not certified" (D9); an explicit deny with a reason still works ([Codex results](harness-agnostic-guard-server/probes/results/codex/README.md)). |
| B2  | Org server-managed Claude settings may override local managed hooks | Deprioritized by D2 (managed settings not used). Probe only if managed settings are reconsidered; then the Claude org admin, not IT                                                                                                                                                                                                                                                                                                                                                                              |
| B3  | Pi has no managed tier                                              | Resolved by D10: `pi` started without the Guard package is a recorded residual; `guard run pi` is the hardened path                                                                                                                                                                                                                                                                                                                                                                                              |
| B4  | GUI apps and outer containment                                      | Outer containment is moot under D5. Still probe whether Claude Desktop and the Codex app load Guard's hooks and honor the `guard-exec` Bash rewrite; if not, they are "not certified" (D9) **Partly probed 2026-11-06:** the Desktop-bundled Claude Code 2.1.317 binary matches the CLI headless (deny, `onFailure`, `updatedInput`, permission modes). The GUI checks need Taylor (steps in the Claude and Codex results READMEs); both apps stay "not certified" until they run.                               |
| B5  | In-process tools and extension code cannot be kernel-contained      | **Accepted 2026-11-06** as a documented v1 residual (with T8 symlink races), bounded by load-time ASK (D7) and hook policy; revisit with an outer ceiling after v1                                                                                                                                                                                                                                                                                                                                               |
| B6  | `sandbox-exec` deprecation                                          | **Accepted 2026-11-06:** keep Seatbelt behind the single `sandbox.lib` backend interface, add a startup self-check that fails closed if it stops working, and revisit if Apple removes it. Follow-up: [lightweight VM alternative](lightweight-vm-containment.md) **Self-check defined 2026-11-06:** checks S1–S5 in [seatbelt results](harness-agnostic-guard-server/probes/results/seatbelt/README.md), including a positive control so a non-applying sandbox cannot pass.                                    |

### Phase 1 probe findings and decisions

Probe results from 2026-11-06 (corrected after the 2026-11-09 review) that bear on decided entries. Taylor decided each on 2026-11-09; the plan
text is updated to match. Evidence is in `probes/results/`.

| ID  | Finding                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | Affects           | Decision                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| P1  | Another PreToolUse hook's `updatedInput` can replace Guard's `guard-exec` rewrite, nondeterministically: Claude CLI 29/40 trials (25/40 in the first run), Desktop binary 4/8, Codex 6/10. A deny is never overridden. User or project hooks did it in the probes; plugin hooks use the same pipeline but were not tested. PostToolUse showed the command that actually ran in all 10 trials, including the 3 Guard won.                                                                                                                                                                                                                                            | D5, D10, T7, T12  | **Decided 2026-11-09 (Taylor):** launcher plus detection, hard-fail. Owning the sandbox is most of Guard's value: if Guard cannot contain Bash, Bash calls are denied and the reason is shown, and `guard run` forces the conditions so this does not happen. `guard run claude` makes Guard the only hook: `--setting-sources ""` (only `--settings` hooks load, H6; `--setting-sources user` is not enough, since user hooks also overrode Guard), Guard's `--settings` with `disableAllHooks: false`, and `--strict-mcp-config`. In plain sessions, `guard install`, SessionStart, and `guard doctor` detect other Bash-matching hooks (user, project, or plugin); if any exist, Bash calls are denied, with the reason and a pointer to `guard run`. PostToolUse detects an overridden rewrite and ends the session in every mode.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| P2  | Workspace settings undo some user-level controls. Claude: project `disableAllHooks: true` disables every hook, including `--settings` hooks unless `--settings` sets `disableAllHooks: false` (known D10 residual); a project `.mcp.json` server starts at launch in print mode without approval, even with user `enableAllProjectMcpServers: false`; project settings re-enable a server excluded by a user allowlist and a plugin disabled by user `enabledPlugins: false`. A user `deniedMcpServers` holds. Codex: project `[features] hooks = false` disables hooks even in an untrusted project. Blocks passed via `--settings` or `--strict-mcp-config` hold. | D7, D10           | **Decided 2026-11-09 (Taylor):** launcher plus preflight. `guard run` passes `--settings` (`deniedMcpServers`, `disableAllHooks: false`) and `--strict-mcp-config`, or the Codex equivalents. In plain sessions, the shim's SessionStart and `guard doctor` scan workspace settings; settings that disable hooks or re-enable blocked items make the session uncertified. A workspace that disables hooks outright, so Guard never runs, stays a recorded D10 residual. Project `.mcp.json` servers keep the session certified: their tool calls are gated like custom tools (D7 call-ASK, D15 annotations, with No / Allow once / Save rules). The launch has already happened, so preflight records it in the audit log, and the trusted UI offers a load rule for future launches: allow or deny this server, written as `deniedMcpServers` or the Codex equivalent. Guard's own user-level MCP blocks use `deniedMcpServers`, not an allowlist. Workspace harness config (`.claude/settings*.json`, `.mcp.json`, `.codex/config.toml`, and similar) was to become a default protected path, agent writes ASK at most (the D23 pattern). **Replaced 2026-11-11 (Taylor)** for agent writes in Pi: they are profile-dependent, and the built-in default profiles ask (Phase 2 gate status; a reliable ask floor is considered in [`harness-config-ask-floor.md`](harness-config-ask-floor.md)). |
| P3  | Claude hook failures fail open unless the hook sets `"onFailure": "block"`; with it, exit 1, crashes, kills, and timeouts block, but a malformed reply with exit 0 still runs. The default hook timeout is 600 s.                                                                                                                                                                                                                                                                                                                                                                                                                                                   | Phase 5 shim, D19 | **Decided 2026-11-09 (Taylor):** no decision change. The shim writes a well-formed deny on any error, and `guard install` writes `onFailure: "block"` plus an explicit timeout above the shim's own deadline.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| P4  | Seatbelt does not nest under harness sandboxes. Claude: the rewrite must set `dangerouslyDisableSandbox: true`, which fails if the user set `allowUnsandboxedCommands: false`. Codex: `guard-exec` runs only with Codex's sandbox off (`danger-full-access`), and the replacement command runs as `/bin/zsh -c` whatever `$SHELL` says (matches the passwd shell; hard-coded zsh not ruled out), so zsh startup files run before `guard-exec`, uncontained.                                                                                                                                                                                                         | D5, T11           | **Decided 2026-11-09 (Taylor):** Claude hard-fail, under P1's rule. If `allowUnsandboxedCommands: false`, or containment otherwise cannot be established, `guard install` and SessionStart fail with the reason, and Bash calls are denied. `guard run claude` forces the setting through `--settings`. Codex: moot while not certified. Shell startup files (`~/.zshenv`, `~/.zshrc`, `~/.zprofile`, `~/.zlogin`, and the bash equivalents) were to become default protected paths, ASK at most, in every harness (T11). **Replaced 2026-11-11 (Taylor)** for agent writes in Pi: they are profile-dependent, and the built-in default profiles ask (Phase 2 gate status; a reliable ask floor is considered in [`harness-config-ask-floor.md`](harness-config-ask-floor.md)). Shell startup files already asked. Shell startup files are in the ask-floor scope (Taylor, 2026-12-01).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| P5  | Pi: a later `tool_call` handler can mutate input after Guard allows, and there is no last-handler guarantee; re-registered tools whose `execute()` re-checks final arguments do bind. Extension factories load `-e`, then trusted project, then settings, then agent-dir, and the earliest-loaded registration of a tool name wins whenever it registers, so a trusted project extension can own a governed tool before a settings-loaded Guard (inferred from load order and W5–W7, not run directly). A settings `extensions`/`packages` entry whose path is missing is skipped silently. The probed extension load failures abort startup.                       | Phase 4, D10, B3  | **Decided 2026-11-09 (Taylor):** ownership rule. A governed tool owned by Guard's `execute()` wrapper is gated by that tool's normal rules. A governed tool name owned by another extension is treated as a custom tool (implicit ASK, D15 annotations), not denied, so extensions such as subagents and webfetch keep working. `guard run pi` uses `-e <guard>` without `-ne`, so other extensions still load and Guard loads first. `guard doctor` warns when the configured Guard path is missing. D10 residuals: a missing configured Guard path starts silently, and in a plain session a trusted project extension can own a governed tool (gated as a custom tool). This replaces the earlier fail-closed ownership check and the `-ne -e <guard>` launcher.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| P6  | Codex has execution paths without PreToolUse: `write_stdin` into an allowed tty, app-server `thread/shellCommand` and `command/exec`, and hosted `web_search`; `workdir` is absent from the hook payload.                                                                                                                                                                                                                                                                                                                                                                                                                                                           | D9, D15           | **Decided 2026-11-09 (Taylor):** no decision change. These paths are recorded as not covered in the Codex certification record; revisit with a newer Codex.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| P7  | Rust shim latency (2.9–3.5 ms p50 across two runs) is about 10× below Node (37–38 ms). Codex runs every command hook through a shell, which adds several milliseconds (about 11 ms p50 with `sh -lc` on 2026-11-06). `sandbox-exec` with a Guard-deny profile costs 10.3 ms p95, so the `guard-exec` path has little headroom.                                                                                                                                                                                                                                                                                                                                      | D11               | **Decided 2026-11-09 (Taylor):** no decision change. It confirms Rust shims. The budget is set in Phase 1's gate status; the `guard-exec` allocation stays at risk until measured with the generated profile.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| P8  | Claude Code PreToolUse `cwd` follows the agent's `cd`, and SessionStart on resume reports the directory of the resuming launch (Codex keeps per-call `cwd` at the root). SessionStart with `source` `clear` or `compact` was not probed.                                                                                                                                                                                                                                                                                                                                                                                                                            | D18               | **Decided 2026-11-09 (Taylor):** already applied as the D18 clarification (see its row): the root is the SessionStart `cwd` of each launch (`startup` or `resume`), with no extra pinning across resumes. The per-call `cwd` only resolves a command's relative operands and never anchors relative rule patterns. A resume from agent Bash is a child launch by process ancestry and stays under the parent ceiling. The adapter ignores `cwd` from `clear`/`compact` SessionStart until probed.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |

### Phase 4 design decisions

These are the choices Phase 4 left open, proposed on 2026-12-05 and decided by
Taylor on 2026-12-06. Each keeps the protocol, state and install layout
unchanged when Phase 6 moves the principal to `_piguard`, and each keeps a
later Rust port of the daemon in view: Rust pieces are library crates a Rust
daemon can link, and every wire contract is a JSON Schema emitted from the
TypeBox source so Rust clients validate the same contract.

- **D24 — Kernel peer identity (D12) and process ancestry.** **Decided
  2026-12-06 (Taylor):** a plain Rust library crate, `guard-peer`, with no Node
  types: `getpeereid`, `LOCAL_PEERPID` and `LOCAL_PEERTOKEN` on a socket fd,
  plus `proc_pidinfo` (ppid, start time, uid) and `proc_pidpath`. A napi-rs
  binding of about 50 lines exposes it to today's Node daemon. `guard-exec`,
  the Tauri UI (to check that it is talking to the real daemon) and the
  Phase 5 hook shims reuse the crate; a Rust daemon would drop only the
  binding. Processes are identified by pid plus start time, never by pid
  alone. Rejected: parsing `lsof` or `ps` output (racy), and a Rust front
  process running Node as a child. **Updated 2026-12-07 (Taylor):** ppid, uid
  and start time come from `sysctl(KERN_PROC_PID)` (`kinfo_proc`, the record
  `ps` uses), not `proc_pidinfo`, which fails with EPERM for processes of
  another uid (launchd, `login`, `sudo`, and every user process once Phase 6
  runs the daemon as `_piguard`). The executable path still comes from
  `proc_pidpath`.
- **D25 — Wire protocol.** **Decided 2026-12-06 (Taylor):** length-prefixed
  JSON frames (u32 big-endian length, 1 MiB cap). Every message is a TypeBox
  schema in one protocol module, emitted as JSON Schema for Rust clients. A
  `hello` exchange carries an integer protocol major version; on a mismatch
  the daemon returns a specific error and closes the connection. The daemon
  returns a random per-start `epoch`, and approvals and exec tickets bind to
  it. Each request carries a per-connection `requestId`. A malformed or
  oversized frame closes the connection.
- **D26 — Cooperative install and state layout.** **Decided 2026-12-06
  (Taylor):** `~/Library/Application Support/PiGuard/` (mode 0700) holds
  `versions/<rev>/` plus a `current` symlink (a copied build, never
  repository-linked); `daemon.json` (store and socket locations, approver and
  `guard-exec` paths), read only from the LaunchAgent's `--config`;
  `run/request.sock` and `run/admin.sock` (directory 0700);
  `store/profiles.jsonc` with its `.bak`; `store/prompts/`; `state/`; and
  `audit/`. Phase 6 moves the same tree under `/Library`. All of it is a Guard
  path.
- **D27 — Node runtime for the cooperative daemon.** **Decided 2026-12-06
  (Taylor):** build the daemon into one bundled ESM file (`esbuild` as a dev
  dependency) and copy the building Node binary into `versions/<rev>/` with
  its SHA-256 in the manifest. The daemon never runs the user's `node`, nvm or
  `NODE_OPTIONS`; the plist sets a fixed environment. Phase 6 replaces the
  copy with a checksum-verified official Node download.
- **D28 — Touch ID, and where decisions are made.** **Decided 2026-12-06
  (Taylor):** an in-repo Tauri v2 plugin (Rust, `objc2-local-authentication`)
  uses a fresh `LAContext` per decision with
  `deviceOwnerAuthenticationWithBiometrics` (Touch ID only, D4). The webview
  never holds the admin connection: it calls a Rust command
  `decide(requestId, choice, viewRevision)`, and the Rust core runs Touch ID
  before it sends the decision. A non-activating `NSPanel` plugin
  (objc2-app-kit) hosts the ASK panel.
- **D29 — Approvers, UI lifecycle and bounds.** **Decided 2026-12-06
  (Taylor),** designed for a later phone approver (D4): approvers are
  pluggable admin clients, not one UI. The daemon accepts up to 4 approver
  connections, each with its own approver identity, and sends every pending
  ASK and change to all of them. The first valid decision wins and the others
  see the request resolved. Each decision carries an attestation. Phase 4
  builds only `local-ui-touchid`, trusted through the peer uid and the
  approver executable path in `daemon.json` (Phase 6 adds the pinned cdhash,
  D3). A later phone app reaches the daemon through an untrusted relay, and
  its decisions are signed by an enrolled iPhone Secure Enclave key behind
  Face ID and verified by the daemon. The local UI is a menu-bar app kept
  alive by its own LaunchAgent; the daemon never launches it. While no
  approver is connected, ASKs wait (Pi has no host timeout, D19) and Pi's
  status says so. Limits are 16 pending ASKs per session and 64 in all; a
  request over a limit is denied with a specific reason. Remote-host agent
  sessions stay out of v1 scope.
- **D30 — Lineage and child ceilings.** **Decided 2026-12-06 (Taylor):** a
  session is registered by its harness process. Its parent is the nearest
  ancestor process, walked by ppid and start time, that is a live session
  process or a `guard-exec` that session launched; the client's claims never
  count. A child runs its parent's effective profile. A worker may select
  another profile without a prompt, but each of its decisions is capped by
  the parent's effective decision for the same call (the stricter wins: deny,
  then ask, then allow), recursively, so a selection can only narrow. Any
  widening is a trusted-UI elevation (D20). A child's posture is at most its
  parent's.
- **D31 — First run, import, and external edits.** **Decided 2026-12-06
  (Taylor):** with no store, the daemon runs the shipped `builtin:default`
  profile until the user imports an existing `profiles.jsonc` and its prompts
  from the UI, reviewing a summary with Touch ID; the daemon then writes its
  own copy, and the repository file stops being authority. If the store's
  hash changes outside the daemon, the daemon fails closed (every governed
  tool is denied with a diagnostic) until the user re-imports or restores the
  backup in the UI. Day to day, Taylor edits profiles in the UI, or edits the
  repository copy and re-imports it.
- **D32 — `guard-exec` spec, Seatbelt generation, and ticket.** **Decided
  2026-12-06 (Taylor):** the core translates policy into a platform-neutral
  `ExecSpec` (shell argv, cwd, env, read and write allow and deny roots,
  network allow or deny, local binding, mach lookups), a JSON Schema contract
  that replaces today's sandbox-runtime-shaped `SandboxSpec`. A Rust library
  crate, `guard-sbpl`, compiles it to SBPL, reproducing sandbox-runtime's
  current macOS profile including its default write paths; `guard-exec` runs
  the result with `sandbox-exec`. After an allow, the daemon issues a
  single-use 256-bit ticket bound to the session, call id, command, cwd,
  policy and posture revisions, and epoch. `guard-exec` redeems it over the
  request socket, and the daemon requires the session process among its
  ancestors. The B6 self-check (S1–S5) runs at daemon start; if it fails, Bash
  is denied with the reason. Network stays allow-or-deny, since today's
  profiles have no domain list. **Updated 2026-12-09 (Taylor),** after the
  `guard-sbpl` oracle and measurements:
  - **Budget:** `guard-exec` keeps byte-exact parity with sandbox-runtime's
    profile, and its p95 budget rises from 25 ms to 45 ms. On the real
    `builtin:default` profile (39.6 KB), plain `sandbox-exec` alone takes
    21.9 ms p50 and 30.4 ms p95, and `guard-exec` adds 5.6 ms and 11.4 ms
    (Apple M5, 300 runs). A per-compile realpath cache trims about 1–2 ms.
  - **Environment:** `ExecSpec` gains an explicit environment overlay the core
    computes: `TMPDIR` set to the session's Guard scratch directory,
    `SANDBOX_RUNTIME=1`, and `JAVA_TOOL_OPTIONS` when local binding is on, as
    today's sandbox-runtime wrapper sets them. Everything else is inherited.
  - **No proxy:** in network deny mode, sandbox-runtime starts a proxy that
    refuses every host and adds three `localhost:<port>` lines to the profile.
    `guard-sbpl` omits both, so the kernel denies all egress, which is
    strictly tighter. A client sees EPERM instead of a proxy refusal.
  - **Mandatory-deny anchor:** `ExecSpec` carries the session root as the
    anchor for sandbox-runtime's mandatory denies (its dangerous files and
    directories). Today sandbox-runtime anchors them at Pi's process cwd,
    which is the session root, so this preserves current behavior when a
    command runs from another directory.
  - **Denial reporting:** each run gets a unique log tag, and the daemon owns
    the single `log stream` that attributes kernel denials to a run, as `main`
    does since `d3014a8`.
  - **Second round, 2026-12-09 (Taylor):** `JAVA_TOOL_OPTIONS` appends
    `-Djava.net.preferIPv4Stack=true` to the inherited value, as
    sandbox-runtime 0.0.71 does, instead of replacing it. `guard-exec`
    resolves the session root with `realpath(3)` and fails closed with
    `session_root_unavailable` when it cannot, because an unresolved root
    spells deny paths that Seatbelt never matches. An approver's rule edit
    (`ask.decide` `ruleEdits`) may carry Bash `sandbox: "off"` only under an
    attestation that proves user presence: local Touch ID, or the enrolled
    phone's Face ID-gated Secure Enclave signature (D29). The daemon rejects
    it from any approver kind without biometric presence. Saving a Bash rule replaces only rules with the same scoping
    fields (pattern, `cwd`, `sandbox` and `argumentPolicy`, derived from the
    rule schema; `argumentPolicy` added 2026-12-10 by Taylor), and a save from
    an ASK carries the matched rule's scope: today's pattern-only match silently drops scoped and
    unsandboxed rules, and Phase 4 fixes it where the daemon takes over saving.
- **D33 — How Pi finds the daemon, and dev daemons (D17).** **Decided
  2026-12-06 (Taylor):** the Pi adapter derives the request socket path from
  the session user's home (D26), with no environment override in normal use.
  A dev daemon is selected by `PI_GUARD_DEV_DAEMON=<socket>` only when the
  process runs under a test runner (`NODE_ENV=test` or Vitest). It honors
  `PI_GUARD_PROFILE_CONFIG`, and every status line and prompt section labels
  the session "dev daemon, not authoritative". Recorded cooperative residual:
  those variables are themselves environment, so the gate stops accidental
  use, not a same-UID process, which can also start `pi` without Guard (D10).
  If the daemon is unreachable or incompatible, every governed tool is denied.

## Completion criteria

- One authoritative, harness-independent policy engine and service; adapters do
  not independently decide policy or administer profiles.
- Existing policy behavior has traceable regression coverage through real public
  boundaries; intentional security changes are separately documented and tested.
- Agents cannot change Guard authority without explicit, presence-verified user
  approval, cannot switch profiles, cannot impersonate user approval, and cannot
  escape certified containment through descendants or alternate tools/launch
  paths.
- Trusted user approval is usable across concurrent sessions and bound to the
  exact reviewed request/revision; UI absence and failures never grant access.
- All claimed CLI/app integrations have version-specific enforcement evidence.
- Service, migration, lifecycle, storage, and recovery are documented and tested.
- SQLite, UI framework, packaging, and privilege choices follow evidence rather
  than becoming prerequisites by assumption.
