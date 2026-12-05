# Phase 1: Pi adapter capabilities, harness coupling, and storage decision

## Status and evidence

Phase 1 deliverable for [the Guard daemon plan](../harness-agnostic-guard-server.md):
the Pi column of the adapter capability matrix, a harness-coupling inventory,
and the storage decision. This is source and documentation inspection, not
probe evidence. Items marked **probe** were run on 2026-11-06 with disposable
sessions against the real `pi` 1.3.0 and a scripted model; each now carries
its result, tagged _(probe)_, with raw output in [Pi results](probes/results/pi/README.md). Other claims are
source or documentation reading. Open choices are referenced by ID in
the main plan's [decision register](../harness-agnostic-guard-server.md#decision-register).

Inspected: code re-verified at main `f0a2970` (this branch's HEAD adds only plan
files); pinned SDK `@earendil-works/*` 1.3.0
(`package.json` devDependencies); installed managed Pi 1.3.0
(`~/.pi/agent/install/current-version`), whose docs and `.d.ts` files were read
from `~/.pi/agent/install/releases/1.3.0/node_modules/@earendil-works/pi-coding-agent/`
(cited below as `sdk:`). The launcher `~/.pi/agent/bin/pi` prefers
`~/.local/share/pi-node/current/bin/node`; that directory does not exist on this
machine, so Pi runs on the `PATH` Node (nvm v24.15.0). Package and SDK
`engines` are `>=22.19.0`. The package-local `node_modules` was absent during
inspection, so no package tests were run. `pi --help` could not run in the
inspection sandbox because it acquires `~/.pi/agent/trust.json.lock`.

File references without a prefix are relative to `home/.pi/agent/packages/pi-guard/`.
`subagents:` means `home/.pi/agent/packages/pi-guard-subagents/`.

## Summary of findings

1. **Unconfigured custom tools are an implicit ASK, not a bypass.** Every
   non-path tool goes through `gateCustomTool` (`extensions/guard.ts:2959-2995`).
   A tool with no matching rule, including one with no rules at all, resolves
   to `ask` (`extensions/guard.ts:4341-4361`, `4459-4469`; `README.md:808-816`).
   That ASK is then resolved by the profile's `implicitAskDecision` (from
   transforms), then by the session posture, then by a prompt; without a UI it
   is denied (`extensions/guard.ts:4643-4646`). Every shipped profile prepends
   `ruleset:codemode` (outer `codemode` call allowed; nested calls are gated
   individually) and `ruleset:subagents` (`subagent`, `subagent_message`,
   `ask_question` allowed), and `ruleset:subagents-off` denies the latter
   (`modules/profiles.lib/index.ts:158-209`; `modules/ruleSets.lib/agentTools.ts:11-37`).
   The user profiles declare only `bash` directly (`home/.pi/agent/pi-guard/profiles.jsonc:8`)
   and inherit the shared tools through `extends`. So `webfetch`, every
   `mcp__*` tool, `tool_search`, and Pi's `powershell` are implicit ASKs. An
   implicit ASK is still not "unavailable": `implicitAskDecision: "allow"` or
   posture `allow` turns it into a silent allow. The main plan's rule that a
   native tool without a verified mapping is unavailable therefore remains an
   intentional behavior change that Phase 2 must record ([D15](../harness-agnostic-guard-server.md#decision-register)).
2. **Live policy is writable from an ordinary workspace.**
   `~/.pi/agent/pi-guard/profiles.jsonc` is a symlink into the dotfiles checkout
   (`home/.pi/agent/pi-guard/profiles.jsonc`). The writer follows the link
   (`modules/profileConfig.ts:1394-1395`), and the store re-reads the file on every
   guarded operation (`modules/profileStore.ts:135`, `extensions/guard.ts:2855`).
   Default write rules allow `*` under the startup directory
   (`modules/ruleSets.lib/paths.ts:215`). Neither the config, prompt, nor worker
   state is in `defaultProtectedPathRules` (`modules/protectedPaths.ts:44-251`),
   and all of `~/.pi` is readable (`modules/ruleSets.lib/paths.ts:61`). A Pi
   session started in the dotfiles repository can therefore edit its own policy,
   and the next tool call adopts the edit.
3. **Authority arrives through environment variables, slash commands, and
   session entries.** These include worker identity, profile and scope
   (`extensions/guard.ts:672-686`), the parent profile exported to children
   (`extensions/guard.ts:945`, `1230`; `subagents:extensions/index.ts:97`, `144`),
   the config path (`extensions/guard.ts:417`; [D17](../harness-agnostic-guard-server.md#decision-register)),
   and the profile and sandbox override restored from the Pi session JSONL
   (`extensions/guard.ts:982-1021`, `947`, `2370`). The session posture is a
   new input of the same kind: `PI_GUARD_POSTURE=deny|allow|off` is read at
   factory time (`extensions/guard.ts:481-505`; `modules/posture.ts:17`), and
   `/posture` changes it in-process and writes it back to `process.env`
   (`extensions/guard.ts:2448-2484`, `2462-2464`). Posture `allow` approves
   every ASK left after composition, with or without a UI
   (`extensions/guard.ts:4636-4651`). Each of these is a self-asserted
   authority input, which the main plan forbids ([D14](../harness-agnostic-guard-server.md#decision-register)).
4. **The extension can fail open.** _(probe)_ Contrary to the earlier reading,
   Pi 1.3.0 does not drop an extension whose factory throws: a missing `-e`
   path, parse error, import throw, factory throw, or missing dependency aborts
   startup with exit 1 in every mode. A factory throw or parse error in a
   settings or package extension, and a factory throw in a trusted project
   extension, do the same (other failure kinds there were not probed). The fail-open cases are `--no-extensions`,
   an omitted package, and a settings `extensions`/`packages` entry whose path
   no longer exists (for example a broken pi-guard symlink), which is skipped
   silently. Handler order follows load order (`sdk:docs/extensions.md:98`).
   Guard loads first (`home/.pi/agent/settings.json:12-18`), so later
   `tool_call` handlers can mutate `event.input` after Guard decides, and Pi does
   not re-validate (`sdk:dist/core/extensions/types.d.ts:978-983`). Only sandboxed
   Bash re-binds the executed command (`extensions/guard.ts:2503-2514`).
5. **Storage recommendation:** v1 keeps a protected, daemon-owned JSONC profile
   store. It adds durability fixes and moves session and worker authority into
   daemon state. Request and approval state stays in memory with restart epochs.
   Audit goes to bounded, versioned, append-only JSONL. SQLite is not justified
   yet ([D21](../harness-agnostic-guard-server.md#decision-register)); a
   follow-up investigation is outlined under
   [Follow-up SQLite investigation](#follow-up-sqlite-investigation).

## A. Pi adapter capability matrix (Pi 1.3.0, macOS)

### Blocking pre-tool events and input rewriting

- **`tool_call`** is awaited before execution. Its result type is
  `{ block?, reason?, terminate? }` (`sdk:dist/core/extensions/types.d.ts:1089-1099`).
  `event.input` is mutable in place, and later handlers see the mutation with
  no re-validation (`types.d.ts:978-983`). A handler failure blocks the tool
  (`sdk:docs/extensions.md:263`). Guard uses this hook as its single gate
  (`extensions/guard.ts:2824-3120`).
- **Input rewriting:** Guard rewrites `bash.command` to inject ripgrep
  protected-path globs (`extensions/guard.ts:2889-2892`). It also rewrites
  `grep` input or blocks it (`extensions/guard.ts:2951-2957`;
  `modules/shell/searchPolicy.ts`). Pi executes the same args object it passes
  as `event.input`, so restarted evaluations reset that object in place from an
  immutable snapshot (`extensions/guard.ts:2837`, `2849-2850`) using
  `defineProperty`, never assignment, so setters such as `__proto__` never run
  (`restoreToolInput`, `extensions/guard.ts:4564-4585`).
- **Input-integrity invariants:** any input with an own `__proto__` key is
  refused as a permission block before evaluation (`extensions/guard.ts:2828-2833`;
  `hasOwnProtoKey`, `4591-4605`). Custom-tool rule and input lookups use own
  keys only (`extensions/guard.ts:4405-4415`, `4482-4497`), and `__proto__` is
  reserved as a profile name and custom tool name. The adapter and daemon
  protocol must preserve all of these.
- **Execution ownership:** Guard re-registers `bash` around Pi's
  `createBashToolDefinition` (`extensions/guard.ts:659`, `2490-2558`) and
  detects loss of ownership with a description marker
  (`extensions/guard.ts:671`, `897-908`). Sandboxed execution is bound to tool
  call ID, command, cwd, revision, and sandbox spec (`extensions/guard.ts:660-668`,
  `2940-2947`, `2503-2514`). Path tools have no execution-time re-binding, so a
  later handler's mutation of `path` is unguarded. _(probe)_ Confirmed: a later
  handler that rewrites `path` after Guard allows it gets the rewritten file
  written; a re-registered tool whose `execute()` re-checks the final
  arguments refuses it.
- **`user_bash`** (`!`/`!!` commands) can supply `operations` or a `result`
  (`types.d.ts:1100-1108`). A handler failure blocks the command
  (`sdk:docs/extensions.md:128`). Guard applies only the sandbox and
  configuration failure here; it does not evaluate command policy or posture
  (`extensions/guard.ts:2773-2822`). User-typed commands are user actions, so
  record this as a deliberate Pi-specific exemption.
- **Other blocking hooks** exist but Guard does not use them: `input` can
  transform or handle input (`types.d.ts:907-930`), and `session_before_*` can
  cancel. A model-call veto hook for codemode `models.*` is absent (see the
  [codemode plan](../codemode-guard-boundaries-and-transparency.md)).

### ASK duration, expiry, and cancellation

- Pi documents no timeout for `tool_call` handlers. Guard's ASK is
  `ctx.ui.custom()` (`extensions/guard.ts:4732`), wrapped so that it rejects
  only on `ctx.signal` abort (`modules/permissionUi.ts:11-45`, `73-107`).
  Interactions are serialized per UI object (`modules/permissionUi.ts:3-9`).
  An ASK therefore blocks until the user answers or the turn is aborted. That
  leaves unbounded time for rule review, but no host-observed expiry. For Pi,
  an expiry must be imposed and must produce a block result (an abort already
  rejects into a handler failure, which blocks). Whether the daemon or the
  adapter imposes it is [D19](../harness-agnostic-guard-server.md#decision-register).
- `confirmOrBlock` is the only path to a prompt (`extensions/guard.ts:4636-4651`).
  It reads the session posture at decision time first: `allow` approves and
  `deny` refuses (`postureDenied`) without opening any UI, with or without
  `hasUI` (`4643-4645`). Only with no posture does a missing UI
  (`print`/`json`) deny (`4646`). RPC sets `hasUI`, but custom components are
  unsupported (`sdk:docs/extensions.md:250-252`). Guard treats a `null` choice
  as a denial with a guidance prompt (`extensions/guard.ts:4732-4812`).
  _(probe)_ Under RPC `hasUI` is true but `custom()` returns `undefined`, which
  Guard reads as "No", so an ASK can never be approved over RPC. The follow-up
  steering `editor` request (after the denial, not the ASK) showed no host
  expiry: it was still pending when the probe driver gave up at 20 s, and
  `select`/`confirm`/`input` were still pending at the probe's own 5 s cutoff.
  `PI_GUARD_POSTURE=allow` and `/posture allow` auto-approve under RPC. Posture in guarded mode,
  including no-UI application, is [D14](../harness-agnostic-guard-server.md#decision-register).
- Staleness after UI waits is handled by refreshing before display, after the
  choice, and after guidance entry (`extensions/guard.ts:4688-4695`, `4762-4774`,
  `4838-4859`). The refresh compares config revision, active profile, and a
  posture revision counter bumped by every `/posture` change, so an answer
  given before a posture change is stale (`refreshAfterPolicyUi`,
  `extensions/guard.ts:1304-1330`, `1327`; `2460`). The evaluation is bounded at
  4 attempts (`extensions/guard.ts:332`, `2844`, `3115-3119`). A rule saved
  during an ASK restarts evaluation (`extensions/guard.ts:3097-3098`,
  `4385-4386`), and the local remember callback is deliberately kept across the
  retry (`extensions/guard.ts:2838-2843`). Same-call reuse of a saved rule is
  therefore current, intentional behavior; the plan's "applies only to later
  evaluations" rule conflicts with it ([D16](../harness-agnostic-guard-server.md#decision-register)).

### Host permission system and bypass

Pi has no approval system of its own (`sdk:docs/security.md:3`), so there is no
bypass mode or allow rule that overrides a block. pi-webfetch has dropped its
own per-origin approval, so pi-guard is now the only approval layer for
`webfetch` (`home/.pi/agent/packages/pi-webfetch/README.md`). The coverage risk
lies in loading and launch environment instead:

- `--no-extensions` / `-ne` and `-e` decide whether Guard loads at all
  (`sdk:docs/cli.md:194-196`).
- Project trust (`--approve`) loads `.pi/extensions` and project packages, which
  can add later `tool_call` handlers or tools (`sdk:docs/security.md:27-61`;
  `sdk:docs/packages.md:19-21`).
- `PI_CODING_AGENT_DIR` relocates all configuration (`sdk:docs/environment-variables.md:81`).
- `PI_GUARD_POSTURE=allow` in the launch environment approves every ASK left
  after composition, including in non-interactive modes (`modules/posture.ts:17`;
  `extensions/guard.ts:4644`).

Certification must therefore bind a guarded launch to a protected agent
directory, a fixed extension set, a refusal of project extensions, and a
controlled launch environment, rather than relying on Guard being present.

### Per-call overhead

The current gate runs in-process. Each guarded call, including every custom
tool call, reads and hashes the whole config (`modules/profileStore.ts:135`;
`modules/profileConfig.ts:1025-1029`), resolves sandbox state, and may parse
shell input. A daemon adds one local IPC round trip per `tool_call` and per
Bash `execute`, plus one per `before_agent_start`. Record a latency budget
against a baseline probe that measures today's per-call cost for Bash, path,
and custom tools. A persistent adapter connection avoids the per-process spawn
cost that command hooks have.

### Ordering, failures, and reloads

- Handlers run in load and registration order (`sdk:docs/extensions.md:98`).
  Guard is first among packages (`home/.pi/agent/settings.json:12-18`), which
  makes it the earliest decider and lets later extensions mutate input after
  its decision. The adapter needs a final re-check, either an `execute` wrapper
  per governed tool or a last-registered hook. _(probe)_ Pi has no last-handler
  guarantee: late or repeated registration does not change the order. Extension
  factories run in this order: `-e` paths, then trusted project extensions,
  then settings `extensions`, then agent-dir extensions
  (`probes/results/pi/raw/L-approve/events.jsonl`). The earliest-loaded
  registration of a tool name wins silently, and `getAllTools()` reports the
  owning file, so the adapter wraps `execute()` for every governed tool and
  checks ownership. Because a trusted project extension loads before a
  settings-loaded Guard, it can take a governed tool in a plain session.
  **Decided 2026-11-09 (Taylor, P5):** a governed tool name another extension
  owns is gated as a custom tool (implicit ASK, D15 annotations), not denied,
  and `guard run pi` uses `-e <guard>` without `-ne`, so other extensions keep
  loading after Guard.
- `session_start` reasons are `startup|reload|new|resume|fork`
  (`types.d.ts:575-578`). Guard re-reads flags only at `startup`
  (`extensions/guard.ts:1335`, `1340-1344`). `session_shutdown` clears sandbox
  caches (`extensions/guard.ts:1389-1393`). Posture is not stored in session
  entries; it lives in factory state and `process.env`. _(probe)_ It survives
  `/reload` and `/new` (the factory re-reads the env), is inherited by Bash
  children, and is lost when a new process resumes with `--continue`.
- Guard records its own errors as fail-closed state instead of throwing
  from its factory (`extensions/guard.ts:694-712`, `729-732`); an invalid
  launch posture is likewise kept as an error that blocks every tool call
  (`extensions/guard.ts:481-497`, `2872-2873`). _(probe)_ Pi itself aborts
  startup on the load failures probed (`Error: Failed to load extension …`,
  exit 1): every failure kind for `-e`, a factory throw or parse error in
  settings and package extensions, and a factory throw in a trusted project
  extension. Only a missing settings path is skipped (finding 4).

### Built-in, custom, MCP, nested, parallel, subagent, and child-harness tools

- **Built-ins:** `read`, `bash`, `powershell` (Windows), `edit`, `write`,
  `grep`, `find`, and `ls` (`sdk:docs/cli.md:140-149`). The `ToolCallEvent` union
  includes `powershell` (`types.d.ts:942-984`). Guard has no specific handling
  for it, so it is gated as an implicit-ASK custom tool. It is Windows-only and
  out of scope, but guarded mode must make it unavailable rather than askable
  ([D15](../harness-agnostic-guard-server.md#decision-register)).
- **Built-in extensions:** `codemode` and `tool_search`
  (`sdk:docs/cli.md:151-156`). The user settings enable `+codemode`
  (`home/.pi/agent/settings.json:7-8`). Shipped profiles allow the outer
  `codemode` call (`ruleset:codemode`); `tool_search` is an implicit ASK.
- **MCP:** tools are named `mcp__<server>__<tool>`, pass through `tool_call`
  (`sdk:docs/mcp.md:77`, `252`), and are `codemode`-exposed by default
  (`sdk:docs/mcp.md:191-195`). Unless configured they are implicit ASKs
  (finding 1). `tool_search` can activate deferred tools (`sdk:docs/extensions.md:183`).
- **Custom-tool ASK and saves:** the prompt shows each top-level argument on
  its own line, truncated in place and escaped for control, bidi, and invisible
  characters (`extensions/guard.ts:4420-4457`; `modules/terminalText.ts`).
  "Save rule(s) to profile…" is offered only when the active profile is
  user-owned (`extensions/guard.ts:2968-2987`); saving goes through
  `rememberCustomToolRules` (`extensions/guard.ts:2020-2245`) and
  `appendCustomToolRules` (`modules/profileConfig.ts:2987`), and saving is not
  approval: the captured request is re-evaluated (`extensions/guard.ts:4385-4386`).
- **Nested calls:** `ctx.executeTool()` goes through validation, `tool_call`,
  and `tool_result`, with `toolCallId = <parent>/<n>` and `parentToolCallId`
  (`types.d.ts:931-941`; `sdk:docs/extensions.md:149`). Guard ignores
  `parentToolCallId`, which is correct for gating, and keys sandbox approvals by
  the nested ID. Coverage is `integrationTests/codemodeSecurity.test.ts` and
  `codemodePermissionUi.test.ts`. Codemode `models.classify()`/`generateImages()`
  is not a tool call and is ungated.
- **Parallel calls:** sibling calls may run concurrently
  (`sdk:docs/extensions.md:124`). Guard serializes refreshes
  (`extensions/guard.ts:1093-1132`), activations (`721`, `927-958`), and dialogs
  (`modules/permissionUi.ts`).
- **Subagents:** the `subagent` tool (`subagents:extensions/index.ts:560`) runs
  `pi --session-id … --no-extensions --tools <allowlist> -e <guard> -e <child-runtime> …`
  in tmux through `/usr/bin/env … /bin/zsh -c 'exec "$@"'`. Authority is passed
  only as environment variables: `PI_SUBAGENT_DEPTH/SESSION_ID/PROFILE/LOADOUT/ATTEMPT_ID/PERMISSIBLE_GLOBS`,
  `PI_CODING_AGENT_DIR`, and `PI_GUARD_POSTURE`
  (`subagents:extensions/interactive/launcher.ts:86-128`). The launcher always
  sets the posture to the parent's current value, or `off` when unset, so a
  stale tmux value cannot leak in (`launcher.ts:113-115`); the posture is not
  part of the digest-checked loadout. The child's profile defaults to the
  parent's exported name (`subagents:extensions/index.ts:144`). This is a
  profile-name ceiling, not an effective-capability ceiling, and posture is
  inherited without any ceiling ([D14](../harness-agnostic-guard-server.md#decision-register)).
  Depth is limited by an environment check (`subagents:extensions/index.ts:444`,
  `568`). Loadout authority files are digest-checked
  (`subagents:extensions/interactive/launcher.ts:43-70`, `247-254`).
- **Child harness launches:** `pi`, `claude`, or `codex` run from Bash execute
  inside the Bash sandbox, but Guard sees only the command string. A nested
  `pi` loads its own Guard from settings with fresh authority and no parent
  ceiling. Only the sandbox's filesystem and network spec limits it. Bash
  inherits the host `process.env`, so a nested `pi` also inherits the parent's
  posture, and the command itself can set `PI_GUARD_POSTURE=allow`.
- **Background work:** sandbox-runtime wraps the whole command, so descendants
  share the sandbox (`modules/sandbox.lib/backend.ts:90-120`). Lifetime
  cleanup of detached descendants is unverified
  ([worker containment plan](../../../../../../plans/worker-containment-and-bash-policy.md), Gate 2).

### Session identity, cancellation, lifecycle, and IPC

There is no authenticated session identity. Guard uses `ctx.sessionManager`
entries and an environment-supplied worker ID (`extensions/guard.ts:673`).
Cancellation is `ctx.signal` (`types.d.ts:239-240`). Commands and idle events
often lack a signal (`sdk:docs/extensions.md:126`). The Pi host process,
extensions, file tools, `webfetch`, and stdio MCP servers run unsandboxed as
the user and can open any local socket or file. A daemon credential readable
from that process is readable by the agent's in-process tools. This is the
central IPC-authentication constraint for Pi.

### Native tool inventory and normalized operations

| Pi tool                                   | Input fields                   | Normalized operation                                  | Current gate                                                                  |
| ----------------------------------------- | ------------------------------ | ----------------------------------------------------- | ----------------------------------------------------------------------------- |
| `bash`                                    | `command`                      | shell command (plus derived path read/write operands) | `gateBash` + Bash sandbox (`extensions/guard.ts:2876-2949`)                   |
| `read`                                    | `path`, `offset`, `limit`      | path read (`read`)                                    | `readPaths` (`extensions/guard.ts:2998-3108`)                                 |
| `grep`                                    | `pattern`, `path?`, `glob?`, … | search content (`grep` read context)                  | `readPaths` + glob injection (`2951-2957`)                                    |
| `find`                                    | `pattern`, `path?`             | search paths (`find` read context)                    | `readPaths`, default path `.` (`4623-4629`)                                   |
| `ls`                                      | `path?`                        | list directory (`ls` read context)                    | `readPaths`, default path `.`                                                 |
| `edit`                                    | `path`, `edits[]`              | path edit                                             | `writePaths` + subagent scope (`3010-3031`)                                   |
| `write`                                   | `path`, `content`              | path write                                            | `writePaths` + subagent scope                                                 |
| `powershell`                              | command                        | shell command (Windows)                               | implicit ASK (custom-tool gate)                                               |
| `codemode`                                | script                         | orchestrator (nested calls gated; `models.*` ungated) | allowed by shipped `ruleset:codemode`                                         |
| `tool_search`                             | query                          | tool activation (no effect itself)                    | implicit ASK                                                                  |
| `mcp__*`                                  | per server                     | custom/MCP tool                                       | `tools.<name>` if configured, else implicit ASK                               |
| `webfetch` (pi-webfetch)                  | URL                            | network fetch (host process, outside sandbox)         | implicit ASK; pi-guard is the only approval layer                             |
| `subagent`, `subagent_message`            | loadout/task                   | child launch / IPC to child                           | allowed by shipped `ruleset:subagents` (or `-off` denies); launcher preflight |
| `ask_question` (pi-guard-subagents child) | question                       | user interaction (no effect)                          | allowed by shipped `ruleset:subagents`                                        |

Input shapes are from `sdk:dist/core/tools/{read,grep,find,ls,edit,write}.d.ts`.
Bash path operands are derived by `modules/shell/pathPolicy.ts` and
`modules/shell/readCommands.ts`. The normalized vocabulary should keep the
existing context names as operation names: `read|grep|find|ls` for reads and
`edit|write|bash` for writes (`modules/policyHelpers.ts:130-139`). Whether
implicit ASK is acceptable for custom/MCP tools, whether unmapped native tools
are hard-unavailable, and whether outer-codemode allow is acceptable shipped
policy are [D15](../harness-agnostic-guard-server.md#decision-register).

### Startup and root semantics

- `startupCwd = path.resolve(process.cwd())` is captured once in the factory
  (`extensions/guard.ts:655`). Path-tool rules resolve against it
  (`extensions/guard.ts:3006-3039`), as do directory bindings
  (`extensions/guard.ts:1008`, `1204-1207`) and worker bindings (`680`).
- Bash evaluation and the sandbox spec instead pass `ctx.cwd` as the startup
  root (`extensions/guard.ts:2879`, `2920`, `762`, `769`), and module defaults
  fall back to `process.cwd()` (`modules/shell/pathPolicy.ts:272`;
  `modules/sandbox.lib/translate.ts:185`).
- These roots agree only while `ctx.cwd` equals the launch cwd. The daemon's
  session root must replace both, and the relationship to the
  [Git plan's](../git-capabilities-and-repository-scope.md) "immutable startup
  workspace" must be stated explicitly ([D18](../harness-agnostic-guard-server.md#decision-register)).

### Additive prompt injection

`before_agent_start` runs once per run and exposes mutable
`systemPromptOptions.sections` (`types.d.ts:720-746`). Guard validates the
structure and sets the `pi_guard` section without replacing the prompt
(`modules/promptSections.ts:12-32`). Each turn the section is rebuilt from the
profile, the sandbox resolution, and `promptFile` (`extensions/guard.ts:2734-2771`).
The Pi adapter keeps this placement, and the daemon supplies the rendered text.
`pi-guard-subagents` imports this module through a relative path into
pi-guard's package (`subagents:extensions/index.ts:52`, `429`), and its
launcher imports `modules/posture.ts` the same way
(`subagents:extensions/interactive/launcher.ts:8`). These are cross-package
internal couplings to replace with a public export.

### Sandbox scope and credentials

Pi has no native sandbox (`sdk:docs/security.md:3`). Guard's sandbox covers
Bash and its descendants only, through the process-global
`@anthropic-ai/sandbox-runtime` `SandboxManager`
(`modules/sandbox.lib/backend.ts:1-125`). It exports `CLAUDE_CODE_TMPDIR`
(`modules/sandbox.lib/temporaryDirectory.ts:101`). File tools, extensions,
`webfetch`, MCP servers, and codemode model calls run in the host process.
`auth.json` is protected only by path rules (`modules/protectedPaths.ts:24-50`),
which bind the path tools and Bash operands, not in-process extension code.
Containment of the Pi host process therefore needs a controlled launch (the
[worker containment plan's](../../../../../../plans/worker-containment-and-bash-policy.md)
whole-worker supervisor), not hooks.

## A2. Harness-coupling inventory

The classes are: **core** (policy evaluation), **life** (Pi lifecycle and
execution), **ui** (Pi presentation), **auth** (authoring
model/validation/commit), and **disc** (runtime discovery from the host,
environment, home, or cwd).

| Location                                                                                                                                                                                                                                                                                                     | Coupling                                                                                         | Class            | Proposed seam                                                                          |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------ | ---------------- | -------------------------------------------------------------------------------------- |
| `extensions/guard.ts:40-56`                                                                                                                                                                                                                                                                                  | `createBashToolDefinition`, `isToolCallEventType`, SDK event/context types                       | life             | Pi adapter only                                                                        |
| `extensions/guard.ts:57`                                                                                                                                                                                                                                                                                     | `Key`, `Text`, `truncateToWidth`                                                                 | ui               | Pi adapter presentation                                                                |
| `extensions/guard.ts:2`                                                                                                                                                                                                                                                                                      | `typebox/value` for Bash result validation                                                       | life             | adapter, keyed to Pi's `outputSchema`                                                  |
| `extensions/guard.ts:290`, `655`, `3843`                                                                                                                                                                                                                                                                     | `__dirname`/`process.cwd()`                                                                      | disc             | daemon-supplied session root; package root from install manifest                       |
| `extensions/guard.ts:417`; `modules/startupProfile.ts:51-52`                                                                                                                                                                                                                                                 | `PI_GUARD_PROFILE_CONFIG`, `PI_SUBAGENT_PROFILE`                                                 | disc             | daemon store location; trusted launch record (D17)                                     |
| `extensions/guard.ts:672-686`                                                                                                                                                                                                                                                                                | `PI_SUBAGENT_PROFILE/SESSION_ID/PERMISSIBLE_GLOBS`                                               | disc             | daemon lineage record created at launch                                                |
| `extensions/guard.ts:295`, `945`, `1045`, `1230`; `subagents:extensions/index.ts:97`, `144`                                                                                                                                                                                                                  | `PI_GUARD_ACTIVE_PROFILE` exported to children                                                   | disc             | daemon parent-ceiling lookup by authenticated lineage                                  |
| `modules/posture.ts:17`; `extensions/guard.ts:481-505`, `2448-2484`, `2462-2464`; `subagents:extensions/interactive/launcher.ts:8`, `113-115`                                                                                                                                                                | `PI_GUARD_POSTURE` read at launch, set by `/posture`, forwarded to children                      | disc (authority) | daemon session attribute set through trusted UI; lineage-bound inheritance (D14)       |
| `extensions/guard.ts:291-293`, `573-610`, `947`, `967-1021`, `2370`                                                                                                                                                                                                                                          | session entries hold profile, sandbox override, and reminders                                    | life (authority) | daemon session state; entries kept as display only                                     |
| `extensions/guard.ts:612-620`                                                                                                                                                                                                                                                                                | entry renderer                                                                                   | ui               | Pi adapter                                                                             |
| `modules/promptSections.ts:1`                                                                                                                                                                                                                                                                                | `BeforeAgentStartEvent` type                                                                     | life             | Pi adapter (pure rendering moves to core)                                              |
| `modules/permissionUi.ts:1`                                                                                                                                                                                                                                                                                  | `ExtensionContext` UI queue                                                                      | ui               | replaced by trusted UI queue; adapter waits on daemon                                  |
| `modules/startupProfile.ts:1`                                                                                                                                                                                                                                                                                | `ExtensionAPI` flag types                                                                        | life             | split: flag definition (adapter) vs `resolveStartupProfile` (core with explicit input) |
| `modules/sandbox.lib/operations.ts:1-2`, `modules/sandbox.lib/types.ts:1`                                                                                                                                                                                                                                    | `BashOperations`, `createLocalBashOperations`                                                    | life             | execution spec in core; Pi `BashOperations` binding in adapter or daemon executor      |
| `modules/sandbox.lib/backend.ts:1-2`                                                                                                                                                                                                                                                                         | `@anthropic-ai/sandbox-runtime` (process-global)                                                 | OS integration   | daemon or supervisor executor, not harness process                                     |
| `modules/sandbox.lib/temporaryDirectory.ts:101`                                                                                                                                                                                                                                                              | sets `CLAUDE_CODE_TMPDIR`                                                                        | disc / OS        | executor-owned environment                                                             |
| `modules/protectedPaths.ts:4`, `24-27`                                                                                                                                                                                                                                                                       | `getAgentDir()`, `homedir()` for `auth.json`                                                     | disc             | daemon-supplied `credentialPaths` per harness                                          |
| `modules/ruleSets.lib/paths.ts:4`, `60-64`                                                                                                                                                                                                                                                                   | `getAgentDir()`, `homedir()` for installed resources                                             | disc             | per-harness resource roots input                                                       |
| `modules/profileConfig.ts:3`, `170`                                                                                                                                                                                                                                                                          | `homedir()` default config path (ignores `PI_CODING_AGENT_DIR`; `README.md:251`)                 | disc             | daemon store path                                                                      |
| `modules/workerProfileAuthority.ts:2`, `28`, `86`                                                                                                                                                                                                                                                            | `os.homedir()`                                                                                   | disc             | migrate into daemon state                                                              |
| `modules/directoryGlobs.ts:1`, `309`; `modules/profilePromptFile.ts:2`, `48`; `modules/sandbox.lib/translate.ts:1`, `30-32`; `modules/shell/pathPolicy.ts:1348-1350`                                                                                                                                         | `homedir()`/`$HOME` expansion                                                                    | disc             | single explicit `home` input                                                           |
| `modules/shell/pathPolicy.ts:272`; `modules/sandbox.lib/translate.ts:185`                                                                                                                                                                                                                                    | `process.cwd()` defaults                                                                         | disc             | required parameter, no default                                                         |
| `modules/policyHelpers.ts:1051`                                                                                                                                                                                                                                                                              | `DEBUG` env for lint output                                                                      | disc (benign)    | explicit option                                                                        |
| `modules/profileAuthoringOverview.ts:1-7`, `profileGeneralEditor.ts:1-8`, `profileOrderedSelectionEditor.ts:1-2`, `profileRuleEditor.ts:1-14`, `profileMetadataEditor.ts:1-8`, `profileAuthoringFlow.ts:1-8`, `profilePromptEditor.ts:1-8`, `profileAuthoringWizard.ts:1`, `profilePicker.lib/index.ts:1-12` | `ExtensionContext`, `Theme`, pi-tui components                                                   | ui               | presentation only; reuse their model inputs in trusted UI                              |
| `modules/ruleEditorDomain.ts:1-10`                                                                                                                                                                                                                                                                           | shared rule-editor domain model; imports only `policyHelpers` and `profileConfig` types (no SDK) | auth (portable)  | trusted UI rule editor model for inline ASK and authoring                              |
| `modules/profileAuthoringModel.ts`, `profileAuthoring.ts`, `profileAuthoringPresentation.ts`, `profileUpdate.ts`, `profileConfig.ts` (commit and validation)                                                                                                                                                 | typebox and jsonc-parser only                                                                    | auth (portable)  | daemon commit API; trusted UI calls it                                                 |
| `modules/policyHelpers.ts`, `policy.ts`, `ruleSpecificity.ts`, `shell/*`, `subagentScopes.ts`, `runtimeRequirements.ts`, `dependencyCaches.ts`, `posture.ts`, `terminalText.ts`                                                                                                                              | typebox only (no SDK)                                                                            | core             | portable core once disc inputs are explicit                                            |
| `subagents:extensions/agents.ts:24`                                                                                                                                                                                                                                                                          | `getAgentDir`, `CONFIG_DIR_NAME`                                                                 | disc             | Pi adapter                                                                             |
| `subagents:extensions/interactive/launcher.ts:53-55`                                                                                                                                                                                                                                                         | `homedir()` authority directory                                                                  | disc             | daemon lineage/loadout store                                                           |

Inline ASK, `/profile-add`, and `/profile-edit` now share one rule editor
(`modules/profileRuleEditor.ts` for presentation and input, over the SDK-free
`modules/ruleEditorDomain.ts`). The trusted UI can reuse that domain model
directly.

### guard.ts regions by target responsibility

| Lines                | Content                                                                                                                              | Target                                                                                                |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------- |
| 1-203                | imports and re-exports for tests and consumers                                                                                       | split per destination                                                                                 |
| 205-267              | test observer seam, `Approval`/`RememberDecision` types                                                                              | adapter or daemon request types                                                                       |
| 269-364              | ANSI, `defaultPolicy`, Pi tool-name sets (296-303), entry types, block-prefix marker                                                 | presentation (ANSI, prefix), core (tool sets become the operation mapping)                            |
| 366-412              | `GuardExtensionAPI`                                                                                                                  | Pi adapter                                                                                            |
| 414-463              | store creation and initial snapshot adoption                                                                                         | daemon store                                                                                          |
| 465-620              | profile lookup, posture state (481-505), picker (508-555), status line with posture (561-570), conflict reminders                    | daemon selection and posture; picker moves to trusted UI; status stays in adapter                     |
| 622-653              | sandbox status and report formatting                                                                                                 | core explanation plus adapter rendering                                                               |
| 655-732              | startup cwd, Pi Bash tool capture, approval map, worker binding from env, startup flag                                               | adapter (flag), daemon (lineage, root, approvals)                                                     |
| 734-908              | sandbox resolution, Bash result validation, ownership                                                                                | daemon or executor (resolution); adapter (Pi result shape, ownership)                                 |
| 910-1330             | activation, session restore, fail-closed state, serialized refresh, `refreshAfterPolicyUi` (1304-1330)                               | daemon authority state machine                                                                        |
| 1332-1393            | `session_start` / `session_shutdown`                                                                                                 | adapter lifecycle that calls daemon session open/close                                                |
| 1395-1702            | authoring command: composition options, wizard, security confirmations, lock force-write (1630-1660), commit                         | trusted UI (wizard, confirmations); daemon (validate, commit); force-write is removed (single writer) |
| 1704-2245            | ASK save: `rememberDecisions` (1728-1822), candidate derivation (1841-1901), shared rule editor loop, custom-tool save (2020-2245)   | daemon derives candidates; trusted UI edits; daemon commits                                           |
| 2247-2358, 2682-2732 | profile, read-only, and Socrates commands and shortcuts                                                                              | adapter opens trusted UI requests; no local commit                                                    |
| 2360-2488, 2562-2580 | sandbox override commands, `/posture` (2448-2484), and shortcuts                                                                     | daemon admin operation through trusted UI only                                                        |
| 2490-2561            | Bash tool override and execution binding                                                                                             | adapter (tool registration) plus daemon (revalidate before execute)                                   |
| 2582-2680            | `/permissions explain` (posture-aware)                                                                                               | core explanation; adapter command                                                                     |
| 2734-2771            | prompt section                                                                                                                       | daemon renders; adapter injects                                                                       |
| 2773-2822            | `user_bash`                                                                                                                          | adapter plus executor                                                                                 |
| 2824-3120            | `tool_call` dispatcher, `__proto__` refusal, in-place input reset                                                                    | adapter normalizes and calls daemon evaluate; mapping table moves to core                             |
| 3123-3818            | Bash gate and evaluation; `resolveBashGate` (3488) shared with explain; `gateBash` (3620) calls `confirmOrBlock` inline (3661, 3691) | core returns `{decision, candidates, message}`; ASK goes to daemon queue                              |
| 3819-4319            | explanation building and formatting, including posture resolution (3817-3833)                                                        | core                                                                                                  |
| 4320-4508            | custom-tool gate, request rendering, and matching                                                                                    | core (prompt at 4362 becomes a daemon request)                                                        |
| 4509-4559            | `stripJsonCommentsAndTrailingCommas` (exported helper)                                                                               | core utility; confirm users                                                                           |
| 4560-4630            | `restoreToolInput`, `hasOwnProtoKey`, path-tool predicates, `toolPath`                                                               | Pi adapter mapping (input-integrity helpers stay with the adapter boundary)                           |
| 4631-4905            | `confirmOrBlock` (posture, then UI), ASK modal, guidance collection, steering text                                                   | trusted UI (modal, guidance); daemon (posture); core (steering text from rules)                       |

`gateBash` and `/permissions explain` already share one resolution function,
`resolveBashGate` (`extensions/guard.ts:3488`), with parity tests in
`integrationTests/explainParity.test.ts`. That is the natural core decision
seam: explain and gate follow the same check order, implicit-ASK resolution,
and posture.

### Pi-shaped vocabulary

- The `tools` schema reserves Pi's built-in names and treats every other key as
  a custom tool (`modules/policyHelpers.ts:294-306`), with `__proto__` reserved.
  Rules are keyed by native tool names, and custom `match` keys are paths into
  Pi input objects (`README.md:808-816`).
- Path contexts are Pi tool names (`modules/policyHelpers.ts:130-139`;
  `extensions/guard.ts:296-301`). `toolPath` assumes a `path` field and
  defaults to `.` for search tools (`extensions/guard.ts:4623-4629`).
- Path patterns resolve relative to Pi's startup directory, and outside paths
  display as `../…` (`modules/profiles.lib/base.ts:66-70`;
  `modules/ruleSets.lib/paths.ts:189-219`). Directory bindings match the
  startup cwd (`extensions/guard.ts:469-471`).
- Installed-resource rules, credential rules, and Pi package reference rules
  hard-code `.pi/agent` layouts (`modules/ruleSets.lib/paths.ts:60-81`;
  `modules/protectedPaths.ts:24-50`).
- `promptFile` resolves package-relative paths for shipped profiles
  (`extensions/guard.ts:2754-2762`), and `color`/`emoji` exist for Pi's status
  line. Both are presentation, not policy.
- The shipped `ruleset:subagents` names Pi-package tools (`subagent`,
  `subagent_message`, `ask_question`) declared once in
  `modules/ruleSets.lib/agentTools.ts`.

Proposal: keep the current keys as the normalized operation names. Each adapter
maps native tools onto those names (for example, Claude Code `Glob` maps to
`find` and `MultiEdit` to `edit`). Custom-tool `match` paths stay
adapter-normalized, and an MCP tool's name is normalized to the same
`mcp__server__tool` form. "No rules" already means implicit ASK for custom
tools; what remains open is whether an implicit ASK may still resolve to allow
through transforms or posture, and whether unmapped native tools must instead
be unavailable ([D14](../harness-agnostic-guard-server.md#decision-register),
[D15](../harness-agnostic-guard-server.md#decision-register)).

## B. Storage decision

### Current storage

- **Profiles:** one JSONC file at `~/.pi/agent/pi-guard/profiles.jsonc` or
  `PI_GUARD_PROFILE_CONFIG` (`modules/profileConfig.ts:158-171`). It is a
  symlink to the git-tracked dotfiles copy (41 commits, 24 comment lines). It is
  validated by a generated JSON Schema (`modules/policyHelpers.ts:511-534`;
  `schemas/`).
- **Schema evolution:** the schema has no version field and there is no
  migration function. The recent removal of `alternatives` from every rule
  schema was a breaking change with no compatibility parser: a rule that still
  declares it fails validation and permissions fail closed, and the shipped and
  personal profiles were rewritten by hand (commit `5b0c23d`). Versioning and
  migration are [D22](../harness-agnostic-guard-server.md#decision-register).
- **Comment preservation:** mutations use `jsonc-parser` `modify`/`applyEdits`
  with fixed formatting (`modules/profileConfig.ts:1004`; edits at `1557`,
  `1602`, `1699`, `1719`, `1968`, `2164`, `2202`, `2372`, `2590`), so hand
  comments survive.
- **Commit paths:** authoring and Bash/path ASK saves go through
  `applyProfileAuthoringCommit` and `applyProfileRuleChanges`
  (`modules/profileConfig.ts:2495`, `2935`). Custom-tool ASK saves add
  `appendCustomToolRules` (`modules/profileConfig.ts:2987`). All of them run
  under `withProfileConfigLock` (`1333`) and `atomicallyWriteProfileConfig`
  (`1372`) with an `expectedRevision` check, so there is one write choke point
  to hand to the daemon.
- **Revision and stale checks:** the revision is the SHA-256 of the whole
  source (`modules/profileConfig.ts:1025-1029`). Authoring and ASK saves carry
  `expectedRevision` (`extensions/guard.ts:1527`, `1578`, `1762`, `2117`), and the
  write re-reads before rename. A same-path compare-then-rename race is
  acknowledged (`modules/profileConfig.ts:1407-1418`). After every UI wait the
  revision, profile, and posture revision are compared
  (`extensions/guard.ts:1304-1330`).
- **Locking:** a hard-link-published lock with an owner-generation file
  (`modules/profileConfig.ts:1228-1264`). It allows bounded synchronous waits of
  25×10 ms through `Atomics.wait`, which blocks the event loop
  (`modules/profileConfig.ts:1083-1088`, `1129-1137`). There is no automatic
  recovery. A user-confirmed force removal is documented as unsafe
  (`modules/profileConfig.ts:1302-1330`; `extensions/guard.ts:1630-1660`).
- **Atomic writes:** an exclusive-create temp file in the target directory
  preserves the mode and then renames, writing through a symlink to its target
  (`modules/profileConfig.ts:1370-1426`). There is no `fsync` of the file or the
  directory, so a crash can lose the rename. There are no code-created backups;
  the `.bak` files in `~/.pi/agent/pi-guard/` were made by hand.
- **Load semantics:** the file is re-read on every guarded operation. An
  unchanged source reuses the snapshot. After a file has been loaded, a missing
  file fails closed (`modules/profileStore.ts:126-177`). External edits become
  authoritative immediately; this is the main plan's "direct external-profile
  reload" path.
- **Worker authority:** one JSON file per worker in
  `~/.pi/agent/pi-guard-worker-profiles/` (`modules/workerProfileAuthority.ts`).
  It is schema-validated and size-capped at 16 KiB (`8-19`). Ancestors are
  checked for uid and no group/other write (`48-107`). Reads use `O_NOFOLLOW`
  (`118-121`), and the binding must match exactly (`137-145`). Writes use
  exclusive-create, mode 0600, and rename without `fsync` (`170-181`). The
  binding is derived from environment variables, and the directory is readable
  by the agent (`modules/ruleSets.lib/paths.ts:61`). Whether a human
  worker-profile selection that widens a profile is an approved elevation is
  [D20](../harness-agnostic-guard-server.md#decision-register).
- **Subagent loadouts:** `~/.pi/agent/pi-guard-subagents-authority/` holds 4,865
  files with mode 0755 and no retention policy. Writes use a non-exclusive
  mode-0600 temp file and rename (`subagents:extensions/interactive/types.ts:346-351`).
- **Session and request state:** the profile and sandbox override live in Pi
  session JSONL entries (`extensions/guard.ts:947`, `2370`, `982-1021`). The
  posture lives only in factory state and `process.env`
  (`extensions/guard.ts:481-505`, `2462-2464`). Pending Bash approvals are in
  memory (`extensions/guard.ts:660-668`). There is no audit trail beyond those
  entries.

### Evaluation against SQLite

| Criterion                          | Protected JSONC store (daemon single writer)                                                                                                                     | SQLite (`node:sqlite`)                                                                                                                                                                                                           |
| ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Transactions                       | One document; a single in-process writer serializes commits; atomic rename plus `fsync` gives all-or-nothing                                                     | Real multi-table transactions                                                                                                                                                                                                    |
| Multi-client                       | The daemon is the only writer. The cross-process lock and force-write go away; clients never open the store                                                      | Same single-writer model; SQLite locking is not needed for correctness                                                                                                                                                           |
| Revisions and stale checks         | Existing source hash and `expectedRevision` carry over unchanged                                                                                                 | Needs a new revision column; equivalent behavior must be rebuilt                                                                                                                                                                 |
| Schema migrations                  | None today (no version field; `alternatives` removal failed closed). Would need a version field plus a migration function; generated schema already exists (D22) | `user_version` plus migration scripts; still has to mirror the profile schema                                                                                                                                                    |
| Durable request and approval state | Not needed: the plan denies pending work on daemon loss, and a restart epoch invalidates approvals. Keep it in memory                                            | Possible, but it would encourage resuming approvals across restarts, which the plan forbids                                                                                                                                      |
| Audit retention                    | Append-only JSONL segments with versioned records, size and age rotation, and an explicit truncation marker; lookup by record ID for rules from past decisions   | Better for queries and retention deletes; the main real benefit                                                                                                                                                                  |
| Packaging                          | No new dependency (`jsonc-parser` is present)                                                                                                                    | No native module. Built into Node; Node 22.19 (the engines floor) emits `ExperimentalWarning` (observed); Node 24.15 runs it without a warning (observed, SQLite 3.51.3). The daemon must pin a Node version and own its runtime |
| Migration risk                     | Low: same file format, moved to a protected location; user-reviewed import                                                                                       | High: lossy for comments and layout, adds a second source of truth during transition, changes every authoring test fixture                                                                                                       |
| Hand editing and comments          | Preserved; reviewed in git today                                                                                                                                 | Lost; requires export/import tooling                                                                                                                                                                                             |
| Protection                         | Requires daemon-owned location and write authority                                                                                                               | Identical requirement; SQLite adds nothing for security                                                                                                                                                                          |

### Recommendation

Recommendation for [D21](../harness-agnostic-guard-server.md#decision-register):
do not adopt SQLite in v1. The plan forbids resuming approvals across a
restart, so the main benefit SQLite would offer, durable request state, is not
wanted. Audit volume for local sessions is small, and bounded JSONL meets the
lookup needs of "create rule(s) from this decision". Comment preservation and
the existing revision semantics are worth keeping, and hand-editable policy is
how this user maintains it today.

v1 storage work for Phases 4 and 7:

1. **Profiles:** the daemon owns the JSONC store in a protected location, not
   symlinked to the repository. The existing commit, validation, and revision
   code is reused, including all three commit paths. Add file and directory
   `fsync`, plus one code-created backup generation per commit. Drop
   cross-process locking and force-write. Schema versioning is D22.
2. **External edits:** direct edits are no longer adopted on read. The daemon
   detects a changed hash and fails closed with a diagnostic. Import goes
   through the trusted UI. Comments survive daemon commits.
3. **Authority state:** worker selections, the session profile, the sandbox
   override, the session posture, lineage, and loadouts move into daemon state
   files with versioned schemas and a retention policy. Pi session entries
   become display-only. Migrate `pi-guard-worker-profiles` and
   `pi-guard-subagents-authority` with a user-reviewed import, then retire the
   environment variables (including `PI_GUARD_POSTURE`) as authority. Posture
   semantics in guarded mode are D14.
4. **Requests and approvals:** held in memory, bound to a restart epoch.
   Pending requests are denied on restart.
5. **Audit:** bounded, redacted, append-only JSONL with schema version and
   rotation. Missing or truncated ranges are reported, never presented as
   complete.

Storage is separate from protection. Any store, JSONC or SQLite, is only as
strong as the daemon's ownership of its directory and write path. An agent
running as the same OS user must not be able to write it. That is decided by
the security and deployment spike, not by this choice.

### Follow-up SQLite investigation

Start this only if a trigger occurs: audit queries become slow or complex, more
than one daemon process needs to write, or the UI needs indexed history across
many sessions. Steps:

1. Prototype `node:sqlite` on the daemon's pinned Node, measuring warnings,
   stability status, and WAL behavior on APFS.
2. Move only audit and decision history first, leaving profiles in JSONC.
3. Specify the schema, `user_version` migrations, retention deletes, backup with
   `VACUUM INTO`, and corruption handling that fails closed.
4. Measure write latency per decision against the adapter latency budget.
5. Decide separately whether profiles should ever move, given the comment and
   hand-editing loss and test fixture churn.

## Conflicts with this plan's authority model

- **Session postures (current code):** `PI_GUARD_POSTURE=allow` approves every
  ASK left after composition, including with no UI
  (`modules/posture.ts:17`; `extensions/guard.ts:481-505`, `4643-4646`). A
  process, including the agent through Bash, can set it for a nested `pi`. That
  conflicts with "environment variables cannot independently grant new
  authority". `/posture` runs in the harness process and changes authority
  locally (`extensions/guard.ts:2448-2484`), which conflicts with "harness
  clients cannot change their own authority". `/posture` also writes
  `process.env`, which Bash children inherit, and the subagent launcher always
  forwards it (`subagents:extensions/interactive/launcher.ts:113-115`), so
  `allow` reaches children without an effective-capability ceiling.
  `transform:allow-asks`-style `implicitAskDecision: "allow"` has the same
  effect from profile composition. All of this is
  [D14](../harness-agnostic-guard-server.md#decision-register).
- **Implicit ASK for unmapped tools (current code):** custom, MCP, and
  unmapped native tools (`powershell`, `tool_search`) share one implicit-ASK
  path, which a transform or posture can resolve to allow. The main plan says a
  native tool with no verified mapping is unavailable in guarded mode
  ([D15](../harness-agnostic-guard-server.md#decision-register)).
- **[Only UI profile switching](../only-ui-profile-switching.md):** proposes
  limiting selectable profiles "by env var" and letting the glob environment
  variable overwrite profile paths. Both make environment variables authority,
  which the main plan forbids. "Automated selection only at session start"
  conflicts with directory bindings re-selecting on resume
  (`extensions/guard.ts:1005-1009`) unless the daemon records the trusted launch.
  A Pi mid-prompt profile switch must become a trusted-UI request, not a local
  commit.
- **[Codemode plan](../codemode-guard-boundaries-and-transparency.md):** treats
  extensions as "trusted" in-process code (principle 6), while the main plan says
  extension code is not automatically trusted. It reuses "Guard's UI queues",
  which the main plan replaces with the trusted UI. It adds Guard session
  entries; these must be presentation, not audit authority. It allows a
  "temporary unrestricted-model option". In guarded mode that option must be
  unavailable, not merely labeled. Shipped profiles now allow the outer
  `codemode` call outright (`ruleset:codemode`); whether that is acceptable
  shipped policy is part of D15.
- **[Worker containment](../../../../../../plans/worker-containment-and-bash-policy.md):**
  calls for parent-owned authority, registry, loadout, and model gateway, and
  for widening through "parent approval or relaunch". In the main plan the
  parent Pi is an untrusted client: authority is daemon-owned, and widening
  requires explicit user approval in the trusted UI. Its retained `warn`
  fallback must be rejected in guarded mode. Its separate per-attempt supervisor
  and `SandboxManager` fit the daemon executor, but ownership must be assigned
  to the daemon.
- **[Subagent capability relaxation](../../../../../../plans/subagent-capability-relaxation.md):**
  current and planned inheritance is profile-name based through
  `PI_GUARD_ACTIVE_PROFILE` (`subagents:extensions/index.ts:144`), and posture
  is now inherited through `PI_GUARD_POSTURE` as well. That conflicts with
  effective-capability ceilings and with the rule that environment variables
  are not authority. "Extension mappings user-controlled/protected" needs a
  daemon owner. Its approved user-temp scratch exception and the planned
  `/dev/null` exception are standing semantics the migration must preserve and
  express in the normalized vocabulary. Its "explicit custom-tool approval in
  restricted children" now runs against shipped defaults: unconfigured custom
  tools are implicit ASKs in parents and children alike, but `ruleset:subagents`
  allows `subagent`, `subagent_message`, and `ask_question` unless
  `ruleset:subagents-off` is composed.
- **[Git scope plan](../git-capabilities-and-repository-scope.md):** resolves
  capabilities "against the immutable startup workspace" and runs Git discovery
  in-process with an ambient environment. Under the daemon, the root is the
  daemon's session root ([D18](../harness-agnostic-guard-server.md#decision-register)),
  and discovery runs in the daemon or launcher with a controlled environment.
  Its six open decisions also gate the normalized definition of `child launch`
  and repository scope.
- **The main plan itself:** same-call reuse of a rule saved during an ASK is
  current, deliberate behavior (`extensions/guard.ts:2838-2843`, `3097-3098`,
  `4385-4386`) and conflicts with the "applies only to later evaluations" rule
  ([D16](../harness-agnostic-guard-server.md#decision-register)).
