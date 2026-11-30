# Phase 1 — threat model, approval UI, and macOS deployment options

## Status and scope

Research and option analysis for the "Security/UX and deployment spike" and the
threat-model deliverable of Phase 1 in
[the main plan](../harness-agnostic-guard-server.md). Nothing here is
implemented or installed. It recommends an architecture, but installation,
privilege, signing, and launcher requirements stay **user decisions**; see
[Decisions for the user](#decisions-for-the-user). The adapter capability matrix
and storage decision are separate Phase 1 deliverables; this document names
the adapter facts it depends on as probes, not as settled results.

Claims fall into three kinds: **verified locally** (a command run on the target
machine on 2026-10-30/11-01, quoted below), **documented** (a vendor page with
URL and access date in [Sources](#sources)), and **to probe** (believed but not
established; each one is a Phase 1 probe before dependent work starts).

## Local evidence (verified, 2026-10-30 to 2026-11-01)

Read-only inspection of the target machine. No configuration was changed.

- macOS 27.2 (build 26B123), Apple M5 MacBook Pro, SIP enabled. The user
  account `taylor.rogers` (uid 503) is in the `admin` group. The machine is
  MDM-managed by JumpCloud: `/Library/Managed Preferences` holds TCC (PPPC),
  service-management (managed login items; only JumpCloud rules today), system
  extension, firewall, and content-filter payloads.
- `/Library/Application Support/ClaudeCode` and `/etc/codex` do not exist, so no
  file-based Claude or Codex managed configuration is deployed. However
  `~/.claude/remote-settings.json` contains `{"channelsEnabled": true}`
  and `~/.claude/policy-limits.json` holds signed organization restrictions,
  i.e. the organization delivers **server-managed Claude Code settings**. This
  matters for option (d) (see [Blockers](#blockers-and-required-probes)).
- The repository links reach live authority today: `~/.claude/settings.json` →
  `~/Code/config/home/.claude/settings.json`, `~/.claude/hooks` →
  `~/Code/config/home/.claude/hooks`, and every `~/.pi/agent/packages/pi-guard*`
  entry → the checkout (setup.sh `PI_PACKAGE_LINKS`, `AGENT_LINKS`). Guard
  policy is repo-linked too: `~/.pi/agent/pi-guard/profiles.jsonc` and
  `~/.pi/agent/pi-guard/prompts` are symlinks into the checkout
  (`scripts/setup/personal-macos.sh:18-19`, run by `setup-personal.sh`, which
  also links the Claude settings file whole at `:22`), and
  `~/.pi/agent/settings.json` is itself a repo link (setup.sh `PI_LINKS`). It
  loads `./packages/pi-guard` as an ordinary package. `~/.codex/config.toml`
  is a plain user file that enables plugins including `browser@openai-bundled`
  and points `notify` at `~/.codex/computer-use/Codex Computer Use.app`.
- Every harness executable is user-writable: `~/.local/share/claude/versions/2.1.303`
  (the active CLI at inspection; `~/.local/bin/claude` has pointed at 2.1.316
  since 2026-11-02, so re-check version-dependent claims against it;
  owner `taylor.rogers`, signed Team ID `Q6L2SF6YDW`, hardened runtime,
  entitlements include `cs.disable-library-validation`, `cs.allow-jit`,
  `automation.apple-events`), `~/.pi/agent/bin/pi` (a shell script that runs
  Node), `/Applications/Claude.app` and `/Applications/ChatGPT.app` (owned by
  the user; `/Applications` itself is `root:admin 775`, writable by any admin
  user's process). ChatGPT.app bundles `Contents/Resources/codex-cli/CodexCLI.app`.
  `~/.local/bin` also contains `cursor-agent`, an unrelated, unguarded harness.
- The Node runtime (`~/.nvm/versions/node/v24.15.0/bin/node`, Team ID
  `HX7739G8FX`) is hardened but entitled with `get-task-allow`,
  `cs.allow-dyld-environment-variables`, and `cs.disable-library-validation`.
  Any process of the same UID can therefore obtain its task port or inject a
  dylib/`NODE_OPTIONS`. **A Node daemon running as the human's UID has no
  integrity against that UID.** `/opt/homebrew` is user-owned as well.
- `node:sqlite` loads in Node 24.15.0. Xcode and the Swift toolchain are
  installed (`/Applications/Xcode.app`, `xcrun` 72).
- `/usr/bin/sandbox-exec` exists; its man page reads "sandbox-exec – execute within
  a sandbox (DEPRECATED)". Running it from inside an existing Seatbelt sandbox
  (this research session runs under Claude Code's sandbox) fails:
  `sandbox-exec: sandbox_apply: Operation not permitted`, exit 71. **Seatbelt
  sandboxes do not nest**: a harness launched under an outer profile cannot apply
  its own per-command sandbox (Claude Code's sandbox, Codex Seatbelt, or Pi
  Guard's `@anthropic-ai/sandbox-runtime` 0.0.71 backend in
  `modules/sandbox.lib/backend.ts`).
- Current Pi Guard containment is Bash-only. `docs/sandbox.md` states that it does
  not contain Pi's in-process `read`/`write`/`edit`/`grep`/`find`/`ls`, custom tools,
  or other extensions, and `onUnavailable: "warn"` falls back to unsandboxed Bash
  (the default is `"block"`).
- Pi Guard changes on main since this analysis started, each reflected below:
  session postures (`modules/posture.ts`: `PI_GUARD_POSTURE=deny|allow`, `/posture`)
  that resolve every ASK left after composition without prompting; implicit ASK
  for custom tools without rules, with pi-webfetch dropping its own per-origin
  approval so Pi Guard is the only approval layer; one shared rule editor for
  inline ASK and profile authoring (`ruleEditorDomain.ts`, `profileRuleEditor.ts`);
  terminal-safe escaping of request and rule text (`modules/terminalText.ts`); and
  removal of `alternatives` from every rule schema (now multiline guidance).

### Probe status

All probes ran on 2026-11-06 (affected cases rerun on 2026-11-09 after a two-reviewer check) against Claude Code 2.1.316 (plus the
Desktop-bundled 2.1.317 binary, headless), Codex CLI 0.162.0-alpha.17.2, and
Pi 1.3.0, through each real CLI with a scripted local fake model, disposable
homes, and no live settings or credentials. Raw output, READMEs, and
per-adapter host-contract baselines (`expected.json`) are under
[probes/results/](probes/results/). The [capability matrix](#harness-capability-matrix-phase-1-probes)
below supersedes the per-claim tags in the threat-model text where they
differ.

| Probe set                                                     | Target                          | Status                                                                                                 |
| ------------------------------------------------------------- | ------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `claude-code/run_hook_probes.sh` H1–H9 (Desktop binary H1–H5) | Claude Code CLI, Desktop binary | Run 2026-11-06, rerun 2026-11-09 after review; [results](probes/results/claude-code/README.md)         |
| `claude-code/run_local_probes.sh` L1–L3, `run_load_probes.sh` | Claude Code CLI                 | Run                                                                                                    |
| `claude-code/desktop/` (GUI)                                  | Claude Desktop Code tab         | Not run: manual steps for Taylor in the Claude results README                                          |
| `codex/00`–`60` with `fake_responses_api.py`                  | Codex CLI                       | Run; [results](probes/results/codex/README.md). M1–M3 (managed config) not run: need a disposable host |
| `codex/app-manual-setup.sh` (GUI)                             | Codex app                       | Not run: manual steps for Taylor in the Codex results README                                           |
| `pi/10`–`50` with `scripted-provider.mjs`                     | Pi 1.3.0                        | Run; [results](probes/results/pi/README.md)                                                            |
| `latency/run.sh`                                              | Rust shim vs Node               | Run; [results](probes/results/latency/README.md)                                                       |
| `seatbelt/selfcheck.sh`                                       | Seatbelt (B6)                   | Run; [results](probes/results/seatbelt/README.md)                                                      |

Harness claims in the threat-model text are tagged _(doc)_ when they rest only
on vendor documentation and _(probe: script)_ when a probe covers them.

## Harness capability matrix (Phase 1 probes)

Tags: **P** probe-backed (2026-11-06, result file in `probes/results/<harness>/`);
**D** doc-sourced only; **—** not applicable. "Desktop" is Claude Desktop's
bundled CLI run headless; GUI behavior is unprobed.

| Capability                                      | Claude Code CLI 2.1.316                                                                                                                                                                                                                                                                           | Claude Desktop                                | Codex CLI 0.162                                                                                                                                                                                    | Codex app         | Pi 1.3.0                                                                                                   |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------- | ---------------------------------------------------------------------------------------------------------- |
| Blocking pre-tool event                         | PreToolUse JSON deny or exit 2 blocks Bash, Write, MCP **P**                                                                                                                                                                                                                                      | same, bundled binary **P**; GUI unprobed      | deny with reason, `decision:block`, exit 2 block `exec_command`, `apply_patch` **P**                                                                                                               | same engine **D** | `tool_call` block **P**                                                                                    |
| Deny survives permission modes and allow rules  | yes wherever the no-hook control runs the call: `acceptEdits`, `auto`, `bypassPermissions`, skip-permissions, user allow `Bash`, `--allowedTools` **P**; `manual`/`plan`/`dontAsk`, project allow rules, and user or project `Bash(touch:*)` blocked without the hook (untested against the hook) | same as CLI **P** (binary)                    | yes: every approval/sandbox row **P**                                                                                                                                                              | **D**             | no host permission system **D**                                                                            |
| Hook error, crash, kill, timeout                | fail open; `onFailure: "block"` closes exit 1, crash, kill, and timeout, not malformed-exit-0 **P**                                                                                                                                                                                               | same as CLI, including timeout **P** (binary) | **fail open, no option (B1)** **P**                                                                                                                                                                | B1 applies **D**  | handler throw blocks **D**; extension load failure aborts startup **P**                                    |
| Default hook timeout                            | 600 s, host kills hook **P**                                                                                                                                                                                                                                                                      | **D**                                         | 600 s default, unclamped, 0 → 1 s per `hooks/list` (listing); a configured 5 s timeout observed expiring **P**                                                                                     | **D**             | no host expiry observed for UI requests (≥ 5 s select/confirm/input, ≥ 20 s editor) **P**                  |
| Input rewrite to `guard-exec`                   | `updatedInput` honored **P**; overridable by another rewriting hook (29/40) **P**                                                                                                                                                                                                                 | honored, overridable (4/8) **P** (binary)     | `exec_command` only, not re-checked; `apply_patch` rewrite not applied; overridable (6/10) **P**                                                                                                   | **D**             | later handler can mutate; `execute()` wrapper binds **P**                                                  |
| `guard-exec` vs harness sandbox                 | needs `dangerouslyDisableSandbox` in rewrite; blocked by `allowUnsandboxedCommands:false` **P**                                                                                                                                                                                                   | **D**                                         | needs `danger-full-access` **P**; replacement runs as `/bin/zsh -c` whatever `$SHELL` says (matches the passwd shell; hard-coded zsh not ruled out), so `~/.zshenv` runs before `guard-exec` **P** | **D**             | no host sandbox **D**                                                                                      |
| MCP/custom tools pass the gate                  | yes (`mcp__*`) **P**                                                                                                                                                                                                                                                                              | yes **P** (binary)                            | from code mode yes; direct call not exercised **P**                                                                                                                                                | **D**             | yes (`tool_call`) **D**                                                                                    |
| Nested/code-mode calls gated                    | —                                                                                                                                                                                                                                                                                                 | —                                             | nested `exec_command` and MCP raise PreToolUse **P**                                                                                                                                               | **D**             | nested calls go through `tool_call` **D**                                                                  |
| Paths that skip the pre-tool hook               | none found among probed tools (Bash, Write, MCP); interactive `!` commands unprobed **P (limited)**                                                                                                                                                                                               | **D**                                         | `write_stdin`, app-server `thread/shellCommand`/`command/exec`, hosted `web_search` **P**                                                                                                          | **D**             | `user_bash` (user-typed) **D**                                                                             |
| Hook-disabling switches                         | `--bare`, `--safe-mode`, `CLAUDE_CODE_SIMPLE`, `CLAUDE_CODE_SAFE_MODE`, `disableAllHooks` (any source) **P**                                                                                                                                                                                      | **D**                                         | `--disable hooks`, `-c features.hooks=false`, project `hooks=false`, child `codex exec`, `~/.zshenv` **P**                                                                                         | **D**             | `-ne`, omitted package, missing settings path **P**                                                        |
| Launcher can pin settings                       | `--settings` with `disableAllHooks: false` beats a project `true` (without it, project `true` also drops `--settings` hooks); `--settings` load blocks beat project re-enables **P**                                                                                                              | —                                             | `-c` per-server MCP disable, `--ignore-user-config` **P**; `-c features.hooks=true` vs project `hooks=false` unprobed **D**                                                                        | —                 | `-ne -e <guard>`, `--no-approve`, `--no-mcp` **P**                                                         |
| Block MCP/plugin/extension load                 | user `deniedMcpServers` holds against project re-allow; user `allowedMcpServers` and `enabledPlugins:false` **workspace can undo**; project `.mcp.json` starts in print mode; `--settings` and `--strict-mcp-config` pin **P**                                                                    | **D**                                         | `-c mcp_servers.X.enabled=false`; plugins only whole or in config file **P**                                                                                                                       | **D**             | launch flags only (order `-e`, project, settings, agent-dir); Guard owning `/mcp` blocks MCP servers **P** |
| Session start root (D18)                        | SessionStart `cwd` = launch dir, and on resume the resuming launch's dir; per-call `cwd` follows `cd` **P**; `clear`/`compact` unprobed                                                                                                                                                           | **D**                                         | SessionStart `cwd` = `-C` dir; per-call `cwd` fixed; `workdir` absent **P**                                                                                                                        | **D**             | factory `process.cwd()` **D**                                                                              |
| Process ancestry for binding                    | hook parent is the CLI process **P**                                                                                                                                                                                                                                                              | **D**                                         | hook command run via a shell (B10x), which may exec the hook: the hook's parent was `codex exec` (15 part 3) **P**                                                                                 | **D**             | in-process **D**                                                                                           |
| Additive context                                | SessionStart/UserPromptSubmit as system-role message, per prompt **P**                                                                                                                                                                                                                            | **D**                                         | SessionStart/UserPromptSubmit as developer-role message **P**                                                                                                                                      | **D**             | `before_agent_start` system-prompt section **D**                                                           |
| Interactive approval surface without trusted UI | print mode denies `ask` **P**                                                                                                                                                                                                                                                                     | **D**                                         | `ask` runs the tool **P**                                                                                                                                                                          | **D**             | RPC `custom()` undefined, so ASK denied; print/json deny **P**                                             |
| Per-call shim cost (p50 / p95)                  | Rust 2.9–3.5 / 4.6–4.8 ms (two runs) **P**                                                                                                                                                                                                                                                        | same                                          | via `sh -lc`: 14 / 16 ms total **P**                                                                                                                                                               | same              | persistent connection 0.01 / 0.02 ms **P**                                                                 |
| Certification status (D9)                       | enforceable deny path; containment needs P1                                                                                                                                                                                                                                                       | not certified until GUI probe                 | **not certified (B1)**                                                                                                                                                                             | **not certified** | enforceable with execute wrapping                                                                          |

## Threat model

### Assumptions

Same as the main plan. The kernel, SIP, launchd, TCC, Secure Enclave, and code
signing work as Apple documents them. The human, acting deliberately with an
administrator password, is trusted and may disable Guard. Everything that runs
with the human's UID and was not started by a verified trusted action is a
potential adversary, including code the human installed (extensions, MCP
servers, plugins, computer-use agents) once a model can influence it.

The decisive fact is that **under same-UID execution, file modes, socket
paths, signal permissions, ptrace rules for the Node runtime, keychain items
without biometric ACLs, and TCC grants all treat the model's subprocesses as the
human**. Any guarantee that needs to hold against the model therefore has to
come from (1) a different principal (UID or root) owning the authority, (2) a
kernel sandbox around the code the model controls, or (3) a hardware-backed
user-presence proof that same-UID code cannot synthesize. The recommendation
uses all three, because each one leaves gaps that the others cover.

### Assets

| Asset                                                                                                        | Why it matters                                                           | Where it lives today                                                                                                                                   |
| ------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Policy: profiles, rule sets, transforms (incl. `transform:allow-asks`), active selection, directory bindings | Defines all authority                                                    | `~/.pi/agent/pi-guard/profiles.jsonc`, a symlink into the repository checkout                                                                          |
| Referenced prompt content (`promptFile`)                                                                     | Shown to the model as Guard guidance; a swap changes behavior            | `~/.pi/agent/pi-guard/prompts`, a symlink into the checkout, and other user-writable files referenced by profiles                                      |
| Session posture (`deny`/`allow`)                                                                             | `allow` approves every ASK left after composition without a prompt (D14) | `PI_GUARD_POSTURE` env var read at Pi load, `/posture` (which also rewrites the process env), forwarded to children by the pi-guard-subagents launcher |
| Worker/session authority (lineage, ceilings, runtime grants)                                                 | Children inherit; forgery means escalation                               | `modules/workerProfileAuthority.ts` state, env vars such as `PI_SUBAGENT_PERMISSIBLE_GLOBS` and `PI_GUARD_POSTURE`                                     |
| Hook configuration that loads adapters                                                                       | Removing or replacing it ungates a harness                               | `~/.claude/settings.json` (repo link), Pi `settings.json` packages, `~/.codex`                                                                         |
| Adapter, daemon, launcher, and UI executables, plus their runtime                                            | Replacing code replaces policy                                           | Repository checkout, user-owned Node                                                                                                                   |
| Harness executables and their extension/plugin/MCP configuration                                             | Trusted component in the model; a patched harness skips hooks            | User-writable paths listed above                                                                                                                       |
| Approval credentials (enrolled key, per-request approvals, any session tokens)                               | Theft or replay approves arbitrary requests                              | Not yet designed                                                                                                                                       |
| Audit and pending-request state                                                                              | Rule derivation from past decisions; forgery fakes provenance            | Not yet designed                                                                                                                                       |
| Containment configuration (Seatbelt profiles, sandbox drop-ins)                                              | Widening it escapes containment                                          | Generated in-process by Pi Guard                                                                                                                       |

### Actors

- **A1 Model via tools.** Anything a native tool can do: Bash and its descendants,
  in-process file tools, web fetch, MCP/custom tools, subagent and background
  tasks, codemode.
- **A2 Model's long-lived subprocesses.** Background jobs, watchers, and dev
  servers that outlive a call and can race files, signal processes, connect to
  sockets, or drive UI.
- **A3 Malicious workspace content.** Repository `.claude/settings.json`, hooks,
  `.mcp.json`, Codex project config, git hooks, `package.json` scripts, `.envrc`,
  symlinks, instructions that try to trick the user into approving.
- **A4 Other harness clients.** Concurrent guarded sessions (possibly of
  another harness) trying to read, cancel, approve, or impersonate each other.
- **A5 Extensions/plugins/MCP servers/mods/computer-use agents.** Installed by
  the user but running arbitrary code in or beside the harness. Pi extensions
  run in-process; Claude Code MCP servers, command hooks, and plugin monitors
  run outside its sandbox ([Claude sandboxing][cc-sandbox]) _(doc)_; Claude Code
  mods can answer `tool.check` after hooks ([Claude permissions][cc-perms])
  _(doc)_; Codex ships computer-use and browser plugins on this machine (config
  verified locally; _probe: codex/00-offline-inventory.sh_ feature list).
- **A6 Unguarded tools already present.** `cursor-agent`, a directly launched `pi`,
  cloud/remote coding sessions, `ssh`, CI runners.

### Attack paths, mitigations, and residual risk

Each entry gives the attack, macOS mitigation options, and what remains. "(b)"
etc. refer to the enforcement options below.

**T1 — Editing repository-linked Guard code or hook configuration.** Today a
single write to the checkout changes Guard code, Guard policy and prompts
(`home/.pi/agent/pi-guard/profiles.jsonc`, `prompts/`), Claude hooks
(`home/.claude/settings.json`, `home/.claude/hooks/*`), or Pi package loading
(`home/.pi/agent/settings.json`), and the next session loads it. In-process
write tools and Bash (whenever its writable roots include the repository) can do
this. _Mitigations:_ install the
enforcing copy into a root-owned tree with root-owned ancestors (`/Library/…`,
not `/Applications`, not `/opt/homebrew`, not `~`); reference it only from
admin-owned managed configuration (Claude `managed-settings.json`/`.d`, Codex
`/etc/codex/requirements.toml`) or from a root-owned launcher; remove the Guard
entries from setup.sh's repo links in the guarded deployment. _Residual:_
user-level configuration remains writable. Claude `allowManagedHooksOnly` _(doc)_
and Codex `allow_managed_hooks_only` _(doc; probe: codex/30-bypass-surfaces.sh
M1, pending)_ make user/project/plugin hooks irrelevant, but
user-level MCP, plugin, and extension configuration still loads code (T13).
Pi has no managed-configuration tier at all (see [Blockers](#blockers-and-required-probes)).

**T2 — Signals and killing.** A same-UID process can `kill -9` a same-UID daemon,
UI, or per-call hook process, and can `launchctl bootout` a user LaunchAgent and
then replace its plist. _Mitigations:_ a daemon under a different UID (b) cannot be
signalled by the human's UID (`kill` requires matching UID or root). Fail-closed
adapters turn daemon loss into denial. The UI can be killed whatever its UID (it
must run in the GUI session, so as the human), which only removes approvals (DoS).
Hook processes are children of the harness and always killable. Claude Code turns
that into a block only with `"onFailure": "block"` (v2.1.295+; 2.1.303 at
inspection, 2.1.316 now) ([Claude hooks][cc-hooks]) _(doc; probe:
claude-code/run_local_probes.sh L2 checks only that the key is accepted on
SessionStart, not that it blocks PreToolUse)_. Codex documents that a
`PreToolUse` hook that errors or times out "can fail the hook without blocking
the tool" ([Codex managed configuration][codex-managed]) _(doc; probe:
codex/10-pretooluse-decisions.sh, codex/20-timeout-and-cancel.sh case B, pending;
killing the hook process has no probe)_. _Residual:_ denial of service
is always possible. For Codex, **killing the hook process may fail open** —
treat this as a certification blocker until a fail-closed setting or behavior is
verified.

**T3 — ptrace/debugger/DYLD/runtime injection.** Same-UID task-port access works
against any process whose binary has `get-task-allow`, including the locally
installed Node. `DYLD_INSERT_LIBRARIES` works on binaries with
`allow-dyld-environment-variables` (Node again). `NODE_OPTIONS=--require`,
`--inspect`, and `ELECTRON_RUN_AS_NODE` work on any Node/Electron process the
attacker launches or configures. _Mitigations:_ run the daemon under a separate
UID (task_for_pid across UIDs requires root). Ship the daemon's runtime inside the
protected install, not the user's nvm Node, and start it from a launchd plist
with a fixed environment. Build the trusted UI as a hardened-runtime binary without
`get-task-allow` or DYLD/library-validation exceptions, which blocks same-user
attach and injection ([hardened runtime entitlements][hr-ents]). For Electron,
disable the `RunAsNode`/`--inspect` fuses. _Residual:_ the harness processes
themselves stay injectable by same-UID code (Claude has
`disable-library-validation`; Pi is plain Node). That is acceptable only if no
authority lives inside the harness — the main plan already requires that.

**T4 — IPC spoofing (Unix sockets, localhost).** Any same-UID process can connect
to a user-accessible socket or a localhost port, pretend to be an adapter or the
UI, or **bind the expected socket path first** and impersonate the daemon to
adapters. _Mitigations:_ put sockets in a root- or service-owned directory that the
human UID cannot create entries in. Adapters verify the server: the peer UID must
be the service UID (`getpeereid`/`LOCAL_PEERCRED`), and a pinned code requirement
can be checked against the peer audit token. The daemon identifies clients by the
peer audit token (`LOCAL_PEERTOKEN`: uid, pid, pidversion) and **binds a request
to a session by process ancestry** (the hook's parent chain reaches a registered
harness root process), never by a session ID the payload claims. Never expose
a TCP listener, so browser pages and DNS rebinding cannot reach it. On the
UI/admin channel the authority is the user-presence signature (T6), not the
transport. For an XPC admin channel, `setCodeSigningRequirement` is per message
using the trailer audit token, and an untrusted peer's message can still reach the
handler, so check on the handler side as well ([Apple forum 837286][xpc-forum2];
[NSXPCConnection docs][xpc-csreq]). _Residual:_ any process descended from session
A can speak as session A. That is inherent and acceptable: it gains only A's
ceiling and can only raise ASKs, never approve them.

**T5 — Reading tokens.** Anything a same-UID process can read (files, env,
non-ACL keychain items, `ps` arguments, other processes' memory via T3) is
readable by the model. _Mitigations:_ avoid bearer credentials for authority. Session
attribution comes from process ancestry, and approval comes from a
non-exportable Secure Enclave key. Any remaining session token is attribution
only (cf. sandbox-runtime: "attribution, not a boundary" ([sandbox-runtime][srt])).
Store service secrets under the service UID. _Residual:_ harness credentials
(Claude OAuth, `~/.codex/auth.json`) stay readable by the harness and therefore by
in-process tools. Bash children are blocked from them only by sandbox read
denies, which Guard should add by default.

**T6 — Automating the approval UI.** AppleScript/`osascript` + System Events,
AX `AXPress`, `CGEventPost`, `tmux send-keys`, and browser automation (Playwright
is in this repo; Codex has browser and computer-use plugins) can all press an
"Allow" control. TCC attributes Accessibility/Automation grants to the
_responsible_ process, so a terminal app the user once granted Accessibility
passes that grant to every descendant, including the model's Bash
([Apple forum 805245][tcc-resp]). AX actions are not keyboard events, so neither
Secure Event Input nor ignoring synthetic events stops them. VoiceOver uses
the same AX surface, so the UI cannot drop AX without harming accessibility.
_Mitigations:_ make **every approval require a Secure Enclave signature gated by
biometrics** (`SecAccessControl` with `.biometryCurrentSet` plus
`.privateKeyUsage`, no reuse window). The UI signs a canonical approval digest
and the daemon verifies it with the public key enrolled at install time. No
event or AX automation can press Touch ID. Seatbelt containment for Bash keeps
`allowAppleEvents` off and denies the LaunchServices/`lsopen` Mach services (Pi
Guard defaults to this, `sandbox.lib/translate.ts:479`, but the personal `mcp`
profile opts in at `home/.pi/agent/pi-guard/profiles.jsonc:757`, which guarded
mode must forbid; Claude defaults to it _(doc)_), so osascript→System Events
fails inside the sandbox. In guarded mode, disable computer-use plugins or make
them unavailable. _Residual:_ automation can still navigate the UI and _open_ a
Touch ID prompt for a request the model raised, so a habituated user may touch
it. Show the operation summary in the system biometric sheet (`localizedReason`),
rate-limit prompts, and never let notifications approve directly. Clamshell use
without Touch ID needs a fallback (decision D4).

_Display spoofing._ Request content (commands, paths, tool arguments, guidance)
is model-controlled and can carry ANSI/CSI sequences, bidi overrides, zero-width
characters, or line separators that make the shown operation differ from the
signed one. Pi Guard already escapes C0/C1 controls, bidi marks, zero-width and
invisible format characters, and line/paragraph separators as `\uXXXX` in the
permission prompt and rule editor (`modules/terminalText.ts`). The trusted UI
must apply the same rule, as one daemon-owned helper shared by every renderer,
and the SE `localizedReason` string must be built from the escaped, length-bounded
form of the daemon-derived operation, never from raw request text.

**T7 — Replay or reuse of approvals.** A captured approval message or signature
could be resent for another request, after cancellation, or after the policy
changes. _Mitigations:_ each approval signs a digest of
`{daemon epoch, request nonce (≥128-bit, daemon-issued), session and lineage
ID, normalized-operation hash, effective scope, policy revision, posture
revision, execution-context hash (cwd, resolved paths, sandbox spec hash),
decision kind, expiry}`. Pi Guard already treats an answer given before a
`/posture` change as stale (`postureRevision` in `extensions/guard.ts`); the
daemon keeps that property, and a posture-resolved decision records the posture
and its source in audit instead of claiming a human approval (D14). The daemon
consumes it once, atomically, and re-checks revision and context before release
and at execution (main plan, "Approval and execution must be bound together").
For Bash, the hook rewrites the command (`updatedInput`; Claude _(doc; no
probe)_, Codex _(probe: codex/10-pretooluse-decisions.sh `rewrite`, pending)_)
to a protected `guard-exec <request-id>` shim. The shim asks the daemon for the
bound,
single-use execution spec and applies the sandbox itself, so the approval and
the executed command cannot diverge. _Residual:_ none known for replay. TOCTOU
between approval and an in-process tool's own `open()` remains (T8).

**T8 — Symlink and ancestor swaps.** Background processes (A2) can swap a
workspace path for a symlink between evaluation and an in-process write, or
replace any user-owned ancestor of a Guard file. _Mitigations:_ every Guard-owned
path has root- or service-owned ancestors. The daemon opens state with
`openat`/`O_NOFOLLOW`, checks owner and mode on each component, and rejects
unexpected owners (generalizing `workerProfileAuthority.ts`). Profiles and
prompt content migrate into the protected store, so they are no longer user files.
Bash runs under a kernel profile, where denies apply to the resolved target.
_Residual:_ in-process native file tools (Claude Read/Write/Edit, Pi
read/write/edit) resolve paths themselves after the hook decides. If the harness
process is not inside an outer Seatbelt profile (option c), a race can redirect an
approved write to another user-writable file (e.g. `~/.zshrc`). Under (b) it
cannot reach Guard authority, but it can plant persistence (T11).

**T9 — Alternate launches of unguarded harnesses or remote executors.** The model
runs `cursor-agent`, a fresh `pi` without Guard, `claude --settings …`,
`npx <agent>`, a cloud/remote session (Claude remote control or channels — the
org currently enables `channelsEnabled`; session-spawning MCP tools; Codex cloud
tasks), or `ssh`/CI as an executor. _Mitigations:_ managed Claude and Codex
configuration applies to **every** launch of those binaries, so a direct `claude`
launch is still hooked. With no registered session, the daemon denies or applies
a minimal default ceiling (decision D6). A child launched from Bash inherits the
parent's Seatbelt ceiling (kernel-enforced on descendants), so it cannot exceed the
parent's filesystem/network boundary even when it has no hooks. Network
allowlists can exclude model API hosts in profiles that do not need them. Policy
maps "spawn session/remote executor" MCP tools to the normalized `child launch`
operation (ASK/deny), and managed settings disable remote-control features where
the org allows. _Residual:_ a profile that allows general network egress allows
remote executors through any reachable service. A child harness inside the
parent sandbox gets the parent's coarse kernel ceiling but not its fine-grained
ASK policy. Uncovered harnesses started by the human are out of scope by
definition.

_Hook-skipping launches and in-harness bypass surfaces._ Besides alternate
binaries, the guarded harnesses have their own switches and paths that may skip
or sidestep hooks. Managed-only hooks are expected to survive some of these;
none is verified. Claude Code _(probe: claude-code/run_local_probes.sh L2,
non-managed sources only)_: `--bare`, `--safe-mode`, `CLAUDE_CODE_SIMPLE=1`,
`CLAUDE_CODE_SAFE_MODE=1`, `disableAllHooks` in `--settings`, user, or **project**
settings (a workspace file, so also A3/T12), and `--setting-sources` (Desktop
side chats pass an empty list). Codex _(probe: codex/30-bypass-surfaces.sh,
pending)_: `write_stdin` into an allowed interactive `exec_command` PTY (no new
PreToolUse event), an alternate `shell` argument the hook does not see, hosted
web search (documented as not hookable), project `.codex/config.toml` with
`[features] hooks = false`, `--disable hooks` / `-c features.hooks=false`, a
child `codex exec --disable hooks` launched from the shell, TUI `!` commands and
app-server `thread/shellCommand`, code-mode nested tool calls, and user-layer
hook trust (`--dangerously-bypass-hook-trust`; untrusted hooks do not run until
reviewed). Each surface needs a managed setting that pins it, a policy mapping
(for example a child-launch ASK), or an explicit "not covered" entry in the
certification record.

**T10 — Child harnesses and subagents.** A shell launches a Guard-adapted
harness and claims a fresh, broader profile through env vars or flags.
_Mitigations:_ the daemon derives lineage from process ancestry. The child's
effective authority is `min(parent ceiling, child request)`, computed by reusing
policy evaluation as an intersection, and any elevation is an ASK to the trusted
UI. Environment variables (`PI_SUBAGENT_*`, `PI_GUARD_POSTURE`, profile flags)
become requests, never grants.

Postures are the sharpest case today. `PI_GUARD_POSTURE=allow` is read from the
environment when Pi Guard loads (`extensions/guard.ts`), `/posture allow` sets it
mid-session and writes it back to `process.env`, and the pi-guard-subagents
launcher forwards the parent's value to every child
(`extensions/interactive/launcher.ts:115`). Under `allow`, every ASK left after
composition is approved before any UI opens, including unparseable-Bash ASKs and
custom-tool implicit ASKs; only allow/deny rules, including protected-path
rules (which cannot be ASK), still apply. A model can therefore run
`PI_GUARD_POSTURE=allow pi …` from Bash and get an unprompted child. A profile
that applies `transform:allow-asks` does the same at composition time. In the
daemon, a `deny` posture only narrows and may come from any source; an `allow`
posture or an allow-asks transform is an elevation and needs the trusted UI with
presence. It is never read from the environment and never inherited without
approval (recommendation recorded in D14).

_Residual:_ ancestry can break if a process daemonizes via launchd
(`launchctl submit`, `open`), which escapes the session. Seatbelt denies
`lsopen`/Apple Events, but launchd job submission from inside the sandbox must be
probed and denied.

**T11 — Persistence outside a session.** Write a LaunchAgent, cron job, login
item, shell rc, git hook, `.envrc`, Pi extension in `~/.pi/agent/extensions`,
Claude plugin, or a replacement harness binary that runs later and unguarded.
Shell startup files also run _inside_ Guard on Codex _(probe: codex B10, B10x,
15 part 3)_: Codex runs command hooks through a shell (zsh observed with
`SHELL=/bin/zsh`, which sources `~/.zshenv` first), and a `~/.zshenv` that
exits when it sees the hook command made the hook never run while the tool
did. Rewritten tool commands run as `/bin/zsh -c` whatever `$SHELL` says. Managed hook commands
must not depend on the user's login shell: pin a fixed shell and environment
(or an exec form, as Claude command hooks allow with `command` + `args`) and
call the protected adapter by absolute path.
_Mitigations:_ default protected-path denies (gate and kernel) for
`~/Library/LaunchAgents`, shell startup files, harness binary/extension/plugin/
config directories, `~/.ssh`, and `.git/hooks`. The launcher verifies the harness
code signature (Team ID, hardened runtime) before starting a certified session.
_Residual:_ the protected-path list can never be complete for "anything that
runs later". Writes allowed in the workspace (e.g. `package.json` scripts) run
whenever the human next runs them unguarded. Document this, don't claim it is
covered.

**T12 — Malicious workspace configuration.** Project `.claude/settings.json`
hooks/allow rules, `.mcp.json`, Codex project config, instruction files that
coach the user to approve. _Mitigations:_ managed-only hooks. Guard returns only
allow/deny, so host allow rules and permission modes cannot widen Guard _(doc;
Claude unprobed; Codex probe: codex/10-pretooluse-decisions.sh mode rows,
pending)_. Guard's own widening modes (postures, allow-asks transforms, T10)
must not be reachable from workspace content either. Managed
MCP allowlists. The trusted UI shows daemon-derived operations, never
agent-authored explanations, as authoritative (main plan). _Residual:_ social
engineering of the human through content the model shows in the harness UI.

**T13 — Arbitrary extension/plugin/MCP/mod code.** Pi extensions share the
process and can wrap tools, call `exec`, or act outside the tool gate. A tool an
extension registers is no longer unhooked: custom tools without rules resolve
through the profile's implicit ASK, and pi-webfetch dropped its own per-origin
approval, so Pi Guard is the only approval layer for them (and the daemon must
normalize custom-tool and webfetch requests as ASK sources). Replacing the Bash
tool is detected (`docs/sandbox.md`, Bash-tool ownership). Claude MCP
servers run outside Claude's sandbox. A Claude mod `tool.check` "can approve a
call that a deny rule refuses or a PreToolUse hook blocked" when neither managed
settings nor a Team/Enterprise login is in effect ([Claude permissions][cc-perms])
_(doc)_.
_Mitigations:_ guarded mode defines a certified load set. Claude: managed settings
present (which also keeps mods from overriding hook blocks),
`allowManagedHooksOnly`, managed MCP allowlist (`managed-mcp.json` / allowed
servers), restricted plugin marketplaces, managed MCP server commands wrapped in
`guard-exec --profile mcp`. Codex: `allow_managed_hooks_only`, pinned
`[features].hooks = true`, and a `requirements.toml` MCP allowlist. Pi: the
launcher starts Pi with an explicit extension set from the protected install and
must disable discovery of user extensions/packages (to probe). _Residual:_ code
inside the harness process can always bypass that harness's own hooks, so a
certified load set is a trust decision, not something Guard can verify
(decision D7).

**T14 — Phishing administrator or biometric prompts.** The user is an admin. The
model can run `osascript -e '… with administrator privileges'`, `sudo -A` with a
fake askpass, or its own LocalAuthentication prompt to collect a password or
touch that the user thinks belongs to Guard. _Mitigations:_ the Bash sandbox
denies Apple Events, and guarded policy should deny `sudo`/`osascript`/`security`
by default. That is not implemented today: no shipped rule set or personal
profile names them, so they fall to implicit ASK (and are auto-approved under an
`allow` posture, D14). Guard's UI never asks for the account password during
normal approvals. Admin authorization is only needed for install/upgrade, which
the user starts from
their own shell. A Touch ID prompt from another app approves nothing in Guard
(only the enrolled SE key counts). _Residual:_ the user can still be talked into
entering their admin password for an agent-prepared action.

**T15 — Supply chain into the protected install.** The model edits the repository
and the user later installs the build. _Mitigations:_ the installer builds from a
committed revision in a clean checkout, shows the commit and diff since the
installed version, verifies the pinned Node runtime against its upstream
signature/checksums, and requires admin authorization. _Residual:_ review
quality; this is the intended trust path, not a bypass.

## Approval UI comparison

All candidates share the same daemon-owned queue: pending requests per session,
bounded, with expiry tied to the host hook timeout (Claude Code default 600 s
for command hooks ([Claude hooks][cc-hooks]) _(doc; no Claude probe)_; Codex
600 s ([Codex hooks][codex-hooks]) _(doc; probe: codex/00-offline-inventory.sh
step 4 and codex/20-timeout-and-cancel.sh, pending)_).
A hook that expires denies, and a later save applies only to later evaluations.

| Criterion                                       | Native Swift/SwiftUI menu-bar app                                                                  | Electron                                | Tauri (Rust + WKWebView)                  | Local browser UI                                                                                                                                                     | Separate terminal/TUI                                             |
| ----------------------------------------------- | -------------------------------------------------------------------------------------------------- | --------------------------------------- | ----------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| Trusted user presence                           | LocalAuthentication + Secure Enclave key natively                                                  | Via native module; larger trusted base  | Via Rust/Swift plugin; small trusted base | WebAuthn platform authenticator (Touch ID) with a credential the daemon pinned at enrollment; a Playwright virtual authenticator cannot produce that key's signature | Needs a separate signed helper for Touch ID                       |
| Automation resistance without presence          | None (AX can press buttons)                                                                        | None; plus RunAsNode/inspect fuse risks | None (AX)                                 | Worst: CDP/Playwright, AppleScript to browsers, any same-UID HTTP client                                                                                             | Worst: `tmux send-keys`, AX on the terminal, possibly TIOCSTI     |
| Automation resistance with SE/WebAuthn presence | Strong                                                                                             | Strong if fuses are hardened            | Strong                                    | Good for the signature; the UI itself is spoofable (fake page shows a different operation)                                                                           | Good for the signature; the display is spoofable in a shared tmux |
| Same-UID injection of UI                        | Hardened runtime blocks attach/DYLD                                                                | Electron surfaces must be fused off     | Hardened runtime blocks attach/DYLD       | The browser is huge and full of extensions                                                                                                                           | Terminal and shell are same-UID and injectable                    |
| Authenticated IPC to daemon                     | Unix socket/XPC; daemon checks the audit-token code requirement plus the signature                 | Same, via native code                   | Same                                      | Must not use localhost TCP without per-request WebAuthn; origin checks are not authority                                                                             | Same as native, via helper                                        |
| Focus/notifications                             | `NSPanel` non-activating, `UNUserNotificationCenter`, menu-bar badge; system focus rules respected | Comparable, less native                 | Comparable                                | A tab can be lost; browser notifications                                                                                                                             | Must already be open and visible                                  |
| Concurrent-session queue                        | List + detail, per-session grouping, one active decision                                           | Same                                    | Same                                      | Same                                                                                                                                                                 | Cramped but feasible                                              |
| Accessibility                                   | VoiceOver, keyboard, Dynamic Type native                                                           | Good (Chromium AX)                      | Good (WebKit AX)                          | Good                                                                                                                                                                 | Good for terminal users; screen-reader TUI support varies         |
| Reuse of TS authoring                           | Only via daemon-hosted model (see below)                                                           | High (TS in process)                    | High for presentation (TS frontend)       | High                                                                                                                                                                 | Highest (current Pi TUI rule editor, `profileRuleEditor.ts`)      |
| Signing/distribution                            | Needs a signing identity for the SE keychain entitlement                                           | Same, plus Electron update surface      | Same                                      | None for UI; WebAuthn RP is localhost                                                                                                                                | Helper needs signing                                              |

**Authoring logic reuse.** Whichever shell is chosen, keep profile-authoring
model, validation, effective-diff computation, and commit **in the daemon** (TS),
exposed as an authoring-session API (open draft → apply edit → validate → preview
effective change → commit with signed approval). Much of this is already
UI-free: the authoring model (`profileAuthoringModel.ts`), the rule-editor domain
model (`ruleEditorDomain.ts`: rules with ANDed glob clauses, rejecting unknown,
duplicate, or reassigned rule and clause IDs on every transition), and commit
validation and application (`validateProfileAuthoringCommit` /
`applyProfileAuthoringCommit` in `profileConfig.ts`). The Pi-TUI layer is
`profileAuthoringFlow.ts`, `profileRuleEditor.ts`, the other `profile*Editor.ts`
files, and `permissionUi.ts`. Inline ASK, `/profile-add`, and `/profile-edit`
now share one rule editor, so `ruleEditorDomain.ts` is the natural seam for the
daemon's authoring-session API. Its contract carries over: saving a rule from an
ASK is not approval. The save is a revision-checked, validated, atomic write;
the captured request is then re-evaluated, and a stale revision writes nothing.
Whether a rule saved during an ASK may allow that same call is D16 in the main
plan. Rule schemas no longer have `alternatives` (folded into multiline
guidance), so daemon schemas and view models must not reintroduce it. Putting the
model in the daemon puts validation and commit in one place regardless of UI
technology. The UI then renders daemon view models.
A SwiftUI app can do that natively. A Swift shell hosting a bundled `WKWebView`
(loaded from the app bundle, no network listener, `WKScriptMessageHandler` bridge)
reuses TS presentation code while keeping native presence and hardened runtime.

**Assessment.** A terminal/TUI or a local browser UI cannot provide a trusted
display under same-UID automation. Either is acceptable only as a _viewer_ whose
approvals are still SE/WebAuthn-signed, and even then the displayed request is
spoofable (a fake page or tmux pane can show a different request than the one
being signed). The signed digest should therefore be rendered by the trusted
shell itself (the SE prompt's `localizedReason`). Electron adds the largest
attack and update surface for no gain over Tauri or a Swift/WKWebView shell.

## macOS enforcement and install options

The options combine; they are not alternatives. For each: protects against
(T-numbers above), admin needs, build/install, guarded development, supervision,
integrity, lifecycle, credentials/network, and consequences of arbitrary code in
the harness.

### (a) Ordinary user LaunchAgent + Seatbelt containment of harness subprocesses

Daemon in `~/Library/LaunchAgents` as the human UID; Bash under per-command
Seatbelt, as Pi Guard does now (wrapping MCP servers in Seatbelt is proposed, not
current).

- **Protects:** T6 only with SE presence; Bash-reachable parts of T1/T8/T11
  through kernel write-denies on Guard paths. **Does not protect** against
  T2 (same-UID kill/bootout and plist replacement), T3 (Node is injectable),
  T4 (fake daemon on the socket), T5, or any in-process tool/extension (T13),
  because authority sits in a principal the harness _is_.
- **Admin:** none. **Build/install:** copy into `~/Library/Application Support`
  — user-writable, so no integrity. **Dev:** trivial.
- **Verdict:** insufficient by itself for "agents cannot mutate Guard authority";
  this is effectively today's posture. Its per-command Seatbelt component is
  still needed under every other option.

### (b) Dedicated service user owning store/socket via LaunchDaemon

Create a hidden role account (e.g. `_piguard`, uid < 500, no shell/home login).
A `/Library/LaunchDaemons/<label>.plist` (root:wheel 644) sets `UserName`,
`KeepAlive`, `ThrottleInterval`, a fixed `EnvironmentVariables`, and launchd
`Sockets` (socket activation, mode set by launchd). The daemon is installed
root-owned at `/Library/PiGuard/versions/<rev>/` with a bundled, pinned runtime
(single-file bundle plus an official Node binary verified by checksum, or Node SEA),
and the store is at `/Library/Application Support/PiGuard/` (`_piguard` 0700).

- **Protects:** T1 for Guard code/state (admin-owned install), T2 (no
  cross-UID kill), T3 for the daemon (cross-UID task port needs root; fixed launchd
  env defeats `NODE_OPTIONS`; Node's `get-task-allow` becomes irrelevant), T4
  (adapters require peer UID `_piguard`; the human UID cannot create entries in the
  socket directory), T5 (store unreadable to the human UID), T8 for Guard
  state. **Does not protect** UI automation (T6, needs SE), in-process tool races
  (T8 residual), persistence (T11), alternate harnesses (T9), or code inside the
  harness (T13).
- **Root is not sufficient:** a root daemon would add nothing over `_piguard` for
  these threats and would run an untrusted-input parser as root. Root is needed
  only at install (create user, write `/Library`, load plist).
- **Admin:** once per install/upgrade/uninstall (`sudo` or a signed `.pkg`).
  The admin password is the trusted install action.
- **Build from repo:** `guard build` (unprivileged, may run inside a guarded agent)
  checks out a _committed_ revision into a temp dir, `npm ci` from the lockfile,
  runs `npm test`, bundles, writes a manifest of file hashes. `sudo guard install
<bundle>` (human-initiated, outside any agent) shows commit + diff vs installed,
  verifies the manifest, copies to `versions/<rev>` root:wheel 0755, atomically
  repoints `current` (a root-owned symlink in a root-owned dir), and
  `launchctl kickstart -k system/<label>`.
- **Guarded development of Guard:** the repository stays freely editable by
  guarded agents (it is no longer authority). New builds run as disposable dev
  daemons under the developer UID with a temp store, temp socket, and temp harness
  config, inside the agent's sandbox; they authorize nothing real. Real-host
  probes of new **managed** hook builds cannot run on the host while production
  managed hooks with `allowManagedHooksOnly` are installed, because managed
  settings are machine-wide. Use a macOS VM (Virtualization.framework, e.g.
  Tart/UTM) with the candidate installed there, then install on the host.
- **Integrity:** root-owned files plus a hash manifest checked at daemon start.
  Code signing is optional for the daemon (UID isolation carries integrity) but
  required for the UI (option e/SE). **Upgrade:** side-by-side versions, atomic
  switch, store schema migration with backup. **Rollback:** admin switches
  `current`. **Uninstall:** admin script removes managed hook entries first
  (returning harnesses to ungated, a deliberate human action), boots out the
  daemon, deletes the user and files, and preserves a store export.
  **Recovery:** a broken daemon makes guarded tools deny; the admin-only
  `guard recover` repairs or rolls back, with no agent-reachable bypass.
- **Credentials/network:** the daemon needs no user keychain or network. Harness
  credentials stay with the harness.
- **MDM note:** JumpCloud already manages login items/TCC here; a LaunchDaemon or
  service user may need IT approval (decision D2).

### (c) Controlled launcher for certified harnesses under Seatbelt

A root-owned `guard launch <harness> [--profile …]` verifies the harness binary
signature (Team ID, hardened runtime, version allowlist), registers the session
with the daemon (session root = verified launch cwd; profile choice confirmed in
the trusted UI if it exceeds the default), then starts the harness, optionally
under an outer Seatbelt "tamper ceiling" profile.

- **Protects:** session identity and root (main plan: root "derived from the
  trusted launch"), T10 lineage root, T11 harness-binary swaps (signature check).
  With an outer profile it also covers T8/T11 for **in-process** tools and
  extension code (kernel write-denies on persistence/config paths apply to the
  whole harness tree), which is the only way to bound T13 code.
- **Cost of the outer profile:** Seatbelt does not nest (verified locally,
  exit 71). The harness's own sandbox (Claude `sandbox.enabled`, Codex
  `workspace-write`, Pi Guard SRT) then fails. Per-command containment must instead
  run in an unsandboxed broker: the hook rewrites Bash to `guard-exec <id>`, which
  asks the daemon-side executor to spawn the bound command under a fresh profile and
  stream I/O back. A fixed outer ceiling also cannot be widened by "allow once";
  operations beyond it must go through the broker. GUI apps (Claude Desktop,
  ChatGPT/Codex app; Chromium/Electron helpers call `sandbox_init` themselves)
  almost certainly cannot run under an outer profile; to probe, expected blocker
  for app certification under (c).
- **sandbox-exec status:** deprecated since at least 2017 (local man page),
  still shipped and functional on macOS 27.2, and still what current tools use:
  sandbox-runtime "Uses `sandbox-exec` with dynamically generated Seatbelt
  profiles" ([sandbox-runtime][srt]); Claude Code documents Seatbelt
  ([Claude sandboxing][cc-sandbox]); Codex documents Seatbelt
  ([Codex sandboxing][codex-sandbox]) and, per third-party source analysis,
  invokes `/usr/bin/sandbox-exec` ([Vaughan 2026][codex-seatbelt-3p]). App Sandbox
  is entitlement-based and static, so unsuitable for developer tools. The heavier
  fallback is a Linux VM/container, which changes the whole tool environment.
  Track removal as a platform risk.
- **Admin:** installing a root-owned launcher (with b). **Dev:** test launcher
  builds in the VM or with a dev daemon. **Credentials/network:** the outer profile
  must allow the keychain (`com.apple.SecurityServer`), `trustd`, and model API
  network, so it cannot deny the harness its own credentials. Bash children get
  stricter per-command profiles.
- **Pi:** a launcher is required regardless, because Pi has no managed config.
  The launcher must start Pi from a protected Pi + Guard install with a fixed
  package/extension set; whether Pi can be told to ignore `~/.pi/agent` packages
  and extensions is a probe.

### (d) Managed hooks

Claude: `/Library/Application Support/ClaudeCode/managed-settings.json` (or
`managed-settings.d/*.json`, or the `com.anthropic.claudecode` MDM domain)
([Claude managed settings][cc-managed]). Codex: `/etc/codex/requirements.toml` with
`[hooks]`, `managed_dir`, `allow_managed_hooks_only`, and `[features].hooks = true`,
or MDM `com.openai.codex` `requirements_toml_base64` ([Codex managed
configuration][codex-managed]).

- **Protects:** T1 for hook config (admin-owned). T9 for direct launches of those
  binaries (managed config applies to every launch, including the desktop app's
  Code tab, which reads "all of these sources" ([Claude managed settings][cc-managed])).
  T12 (`allowManagedHooksOnly` blocks user/project/plugin hooks; with managed
  settings present, mods cannot override hook blocks ([Claude permissions][cc-perms])).
  It also locks sandbox options (`failIfUnavailable`, `allowUnsandboxedCommands:
false`), MCP allowlists, and bypass/auto-mode disables. Claude hook semantics
  meet the plan only with `"onFailure": "block"` (otherwise a timed-out PreToolUse
  "continues through the normal permission flow" ([Claude hooks][cc-hooks])).
- **Does not protect:** a local admin "can edit the managed source itself"
  ([Claude managed settings][cc-managed]); that is the human, so in-model, but it
  means admin auth must never be agent-reachable (T14). **On this machine the org
  delivers server-managed Claude settings.** Under the default `first-wins`
  behavior, "the first source with a policy key supplies the policy and the rest
  are skipped", and remote settings rank above MDM and files, so a local
  `managed-settings.json` would likely be **ignored** unless the org sets
  `managedSourcesBehavior` to merge or delivers Guard's hooks itself. Verify with
  `/status` in a VM. Codex ranks MDM above system `requirements.toml`, with
  field-specific hook composition; also probe for org cloud requirements.
- **Admin:** yes (writes under `/Library`, `/etc`). Hook commands point at the
  protected install's absolute paths. **Dev/testing:** VM only for managed-hook
  probes (see b). **Upgrade:** content changes only when the hook binary
  protocol changes. **Uninstall:** remove the managed entries.

### (e) Narrowly privileged helper (SMAppService / XPC)

An app-bundled LaunchDaemon registered via `SMAppService.daemon(plistName:)`,
which "provides a replacement for installing property lists in
/Library/LaunchDaemons" subject to user approval in Login Items
([SMAppService][smappservice]), exposing a tiny XPC interface (e.g. "write
Guard's managed-settings drop-in", "create/repair service user").

- **Protects:** nothing beyond (b)/(d); it is a packaging mechanism for them that
  gives a native install/approval UX and code-signature-bound XPC.
- **Costs:** requires a signed app (practically Developer ID for distribution).
  Reported approval-UX bugs on macOS 13.x ([Apple forum 721919][smapp-forum]).
  Adds a root process with an IPC surface, and the org MDM may restrict
  background items. Don't adopt unless the daemon needs to change root-owned
  config at runtime. **To probe:** whether Claude accepts a `managed-settings.d`
  file owned by `_piguard` (which would let the daemon update per-profile
  sandbox config without root). If not, per-profile sandbox config should go
  through `guard-exec` (option c broker) instead of rewriting managed settings.

## Recommended architecture

Recommendation, subject to the decisions below:

1. **Authority under a separate UID (b).** A `_piguard` LaunchDaemon owns policy,
   prompt content, sessions/lineage, request queue, approvals, and audit in a
   service-owned store. The daemon is installed root-owned from a committed repo
   revision by a human-run admin install, with a bundled runtime (D11).
   Unix-socket IPC with audit-token peer checks (D12); session binding by
   process ancestry. Session posture is daemon-held session authority, never an
   env input (D14).
2. **Approval by Secure Enclave signature (T6/T7).** A hardened-runtime, signed
   native shell (SwiftUI, or Swift hosting a bundled WKWebView for TS
   presentation), installed root-owned outside `/Applications`. Each decision is
   signed by a biometry-gated SE key enrolled at install; the daemon verifies
   it with node:crypto. Authoring model/validation/commit live in the daemon.
   The UI cannot approve on transport alone; notifications only open the panel.
3. **Managed hooks (d) for Claude Code and Codex**, pointing at protected adapter
   binaries, with `allowManagedHooksOnly`/`allow_managed_hooks_only`,
   `onFailure: block`, managed MCP/plugin restrictions, and locked sandbox
   settings. Adapters impose their own deadline below the host timeout and return
   an explicit deny on any daemon error.
4. **Execution binding via `guard-exec` (c, broker part).** Hooks rewrite Bash to a
   protected shim that executes the single-use, daemon-bound spec under a fresh
   per-command Seatbelt profile (the current SRT translation moved behind the
   daemon). This keeps per-session/per-profile containment without nesting and
   without rewriting machine-wide managed settings.
5. **Launcher (c) for Pi (required) and optionally for CLIs (D10)**, to
   establish the trusted session root and verified harness binary. An outer
   whole-harness
   Seatbelt ceiling is a separate decision (D5): it is the only bound on in-process
   tool races and extension code, but it disables harness-native sandboxes and is
   unlikely to work for GUI apps.
6. **No privileged helper (e)** unless a probe shows the daemon must rewrite
   root-owned configuration at runtime (D13).
7. **Development:** repository edits stay unrestricted for Guard source, while
   Guard paths in setup.sh stop linking into live config. Dev daemons are
   disposable and non-authoritative, and managed-hook certification runs in a
   macOS VM before host install.

What this achieves against the threat model: Guard authority, store, daemon,
hook configuration, and approval credentials are out of reach of the human UID's
unprivileged processes (T1–T5, T7). Approvals cannot be automated (T6), only
socially engineered. Bash descendants are kernel-contained and bound to
approvals. What it does not achieve without D5: kernel containment of in-process
native tools and extension code inside the harness. These remain hook-gated
only, which leaves T8 races and T13.

## Decisions for the user

1. **D1 — Authority principal.** (i) Dedicated service UID + LaunchDaemon
   (recommended; admin at install only). (ii) User LaunchAgent (no admin; fails
   T2–T5, so it cannot meet the plan's invariants; acceptable only for a
   labelled "cooperative" milestone). (iii) Root daemon (no gain over (i), larger
   blast radius).
2. **D2 — Admin install and managed settings.** _Decided 2026-11-06 (see the
   main plan's register):_ no IT-owned files are involved; JumpCloud payloads do
   not touch Claude or Codex, and the org's Claude settings are server-managed by
   the Claude org admin. Claude managed-settings files are not used; Claude runs
   through the launcher plus non-managed hooks, with weaker hook protection until
   B2 is known. Admin-password installs are the user's own approval.
3. **D3 — Signing identity.** Biometry-gated Secure Enclave keys need a
   provisioning-profile-backed keychain entitlement (errSecMissingEntitlement
   otherwise; a free Personal Team reportedly suffices locally) ([Apple forum
   113232][se-forum]). Options: paid Apple Developer ID (also notarization,
   SMAppService), free Personal Team (local only, 7-day profile expiry is typical
   for free teams; to verify), or no SE (LocalAuthentication result trusted from a
   hardened UI process, weaker: relies on UI process integrity).
4. **D4 — Presence fallback.** Touch ID only (clamshell/external keyboard
   without Touch ID means no approvals), `.userPresence` (adds password
   fallback in the system sheet), or Apple Watch unlock. Tradeoff: availability
   vs phishing surface.
5. **D5 — Outer whole-harness Seatbelt ceiling.** None (simpler; native tools and
   extensions hook-gated only), CLI-only via launcher (disables harness-native
   sandboxes; requires the `guard-exec` broker for all Bash; GUI apps
   unsupported), or none plus a narrower certified feature set.
6. **D6 — Unregistered sessions.** For a managed-hooked harness started without
   the launcher (including Claude Desktop): deny all tools until you pick a
   profile in the trusted UI (with Touch ID), or apply a fixed minimal default
   ceiling.
7. **D7 — Certified load set.** Which Pi extensions, Claude plugins/MCP servers/
   mods, and Codex plugins (notably `browser`, computer use) are allowed in
   guarded mode. Everything else is unavailable, not silently covered.
8. **D8 — UI shell.** SwiftUI-native (best platform integration, re-renders
   daemon view models) vs a Swift shell hosting a bundled WKWebView (reuses TS
   presentation); the recommended architecture names these two. Tauri stays
   listed because the comparison rates it equal on presence and hardening, but it
   needs a Rust/Swift plugin for the SE key and adds a toolchain, so it is a
   fallback rather than a recommendation. Electron, browser-only, and TUI-only
   are not recommended as the approval authority.
9. **D9 — Scope if blockers hold.** Ship Pi (+ Claude CLI) first and mark Codex
   and the desktop apps "not certified", or pause multi-harness work.
10. **D10 — Controlled launcher.** Required for Pi, optional for CLIs; harness
    version allowlist and profile-confirmation UX are open. Recommendation:
    required for Pi (option c, Recommended architecture item 5).
11. **D11 — Install tooling and runtime.** `guard build` + `sudo guard install`
    vs a signed `.pkg`; checksum-verified official Node binary vs Node SEA
    (option b). No recommendation.
12. **D12 — Admin/UI channel.** Unix socket vs XPC (T4). Recommendation: a Unix
    socket is implied by the architecture; XPC needs per-message,
    handler-side code-signature checks.
13. **D13 — Privileged helper.** Recommendation: none unless a probe shows the
    daemon must rewrite root-owned configuration at runtime (option e).

Postures and allow-asks transforms in guarded mode are D14 in the main plan's
decision register (see T7, T10, T12, T14).

## Blockers and required probes

- **B1 — Codex hook failure is fail-open.** Documented: errors, timeouts, and
  malformed responses "can fail the hook without blocking the tool"; unsupported
  output "continues the tool call" ([Codex hooks][codex-hooks]; [Codex managed
  configuration][codex-managed]). The adapter can answer an explicit deny on
  daemon trouble, but a same-UID process killing the hook process, or the hook
  crashing, may permit the call (probes: codex/10-pretooluse-decisions.sh and
  codex/20-timeout-and-cancel.sh, pending; no probe kills the hook process yet).
  **Blocks Codex certification** unless a probe
  finds a fail-closed option, or the user accepts a documented exception (which
  the main plan forbids).
  **Probe result (2026-11-06): confirmed.** Timeouts, `kill -9`/SIGTERM of the
  hook, exit 1, invalid JSON, `continue:false`, `ask`, and a deny without a
  reason all let the call run; no fail-closed option exists. Codex CLI and app
  are "not certified" (D9).
- **B2 — Org server-managed Claude settings may override local managed hooks.**
  `remote-settings.json` shows a remote policy key, and first-wins precedence
  would skip the local file. Probe in a VM signed in with the org account and on
  the host with `/status`; the existing Claude probes use a fake base URL, which
  skips the server-managed fetch, so they cannot test this. If confirmed, Claude
  certification requires the org admin to deliver Guard's hooks or set
  `managedSourcesBehavior: merge`.
- **B3 — Pi has no managed tier.** A directly launched `pi` loads user-writable
  settings/packages. A guarded Pi exists only via the launcher from a protected Pi
  install; probe whether Pi can be forced to ignore user packages/extensions.
  Inside a guarded session, a child `pi` is bounded by the parent's kernel ceiling
  but not policy-gated.
- **B4 — GUI apps and outer containment.** Claude Desktop and the ChatGPT/Codex app
  cannot be launched by the controlled launcher, and Seatbelt does not nest. Their
  certification depends on managed hooks + `guard-exec` only (no kernel bound on
  in-process tools). Probe whether the desktop Code tab honours `onFailure`,
  `updatedInput`, and managed sandbox settings identically to the CLI.
  **Probe result (2026-11-06):** the bundled Claude Code 2.1.317 binary matches
  the CLI headless; the GUI checks are written up for Taylor and not yet run.
- **B5 — In-process tools and extension code** cannot be kernel-contained
  without D5's outer profile. The plan's "containment must cover … agent-accessible
  alternative execution paths" is met for Bash descendants and wrapped MCP
  servers, and only by hook policy for native file tools. Record this explicitly
  per harness rather than claim coverage.
- **B6 — sandbox-exec deprecation.** No supported public replacement for
  per-process CLI sandboxing exists. Accept the platform risk or plan a VM fallback.
- **Further probes.** Done 2026-11-06: Claude PreToolUse deny under every
  permission mode and allow rule (holds), and `updatedInput` rewriting to a
  `guard-exec` shape (works, but another hook's rewrite can override it: P1 in
  the main plan). Still open: managed-settings file reload latency
  for running sessions; `LOCAL_PEERTOKEN` ancestry binding across the Claude
  Desktop process tree; denial of `launchctl submit`/`open` inside Seatbelt; SE
  signing from an ad-hoc/Personal Team build on macOS 27.2; whether a
  `managed-settings.d` file owned by a non-root user is honoured.

## Sources

Accessed 2026-10-30 to 2026-11-01 unless noted.

- [cc-hooks]: Claude Code hooks reference — https://code.claude.com/docs/en/hooks
- [cc-perms]: Claude Code permissions — https://code.claude.com/docs/en/permissions
- [cc-managed]: Claude Code managed settings — https://code.claude.com/docs/en/managed-settings
- Claude Code settings and precedence — https://code.claude.com/docs/en/settings
- [cc-sandbox]: Claude Code sandboxing — https://code.claude.com/docs/en/sandboxing
- [codex-hooks]: Codex hooks — https://learn.chatgpt.com/docs/hooks
- [codex-managed]: Codex managed configuration — https://learn.chatgpt.com/docs/enterprise/managed-configuration
- [codex-sandbox]: Codex sandboxing — https://learn.chatgpt.com/docs/sandboxing
- [codex-seatbelt-3p]: D. Vaughan, "Inside the Codex Sandbox" (third-party, unverified) — https://codex.danielvaughan.com/2026/04/08/codex-sandbox-platform-implementation/
- [srt]: anthropic-experimental/sandbox-runtime README — https://github.com/anthropic-experimental/sandbox-runtime
- [xpc-csreq]: NSXPCConnection `setCodeSigningRequirement(_:)` — https://developer.apple.com/documentation/foundation/nsxpcconnection/setcodesigningrequirement(_:)
- [xpc-forum2]: Apple Developer Forums 837286, outgoing XPC to untrusted peer — https://developer.apple.com/forums/thread/837286 ; also 681053 — https://developer.apple.com/forums/thread/681053
- [tcc-resp]: Apple Developer Forums 805245, TCC responsibility inheritance — https://developer.apple.com/forums/thread/805245
- [hr-ents]: `com.apple.security.cs.debugger` entitlement — https://developer.apple.com/documentation/bundleresources/entitlements/com.apple.security.cs.debugger
- [smappservice]: SMAppService — https://developer.apple.com/documentation/servicemanagement/smappservice
- [smapp-forum]: Apple Developer Forums 721919, SMAppService embedded LaunchDaemon UX — https://developer.apple.com/forums/thread/721919
- [se-forum]: Apple Developer Forums 113232, SecAccessControl/keychain entitlement — https://developer.apple.com/forums/thread/113232

[cc-hooks]: https://code.claude.com/docs/en/hooks
[cc-perms]: https://code.claude.com/docs/en/permissions
[cc-managed]: https://code.claude.com/docs/en/managed-settings
[cc-sandbox]: https://code.claude.com/docs/en/sandboxing
[codex-hooks]: https://learn.chatgpt.com/docs/hooks
[codex-managed]: https://learn.chatgpt.com/docs/enterprise/managed-configuration
[codex-sandbox]: https://learn.chatgpt.com/docs/sandboxing
[codex-seatbelt-3p]: https://codex.danielvaughan.com/2026/04/08/codex-sandbox-platform-implementation/
[srt]: https://github.com/anthropic-experimental/sandbox-runtime
[xpc-csreq]: https://developer.apple.com/documentation/foundation/nsxpcconnection/setcodesigningrequirement(_:)
[xpc-forum2]: https://developer.apple.com/forums/thread/837286
[tcc-resp]: https://developer.apple.com/forums/thread/805245
[hr-ents]: https://developer.apple.com/documentation/bundleresources/entitlements/com.apple.security.cs.debugger
[smappservice]: https://developer.apple.com/documentation/servicemanagement/smappservice
[smapp-forum]: https://developer.apple.com/forums/thread/721919
[se-forum]: https://developer.apple.com/forums/thread/113232
