# Pi Claude provider

Repo-owned `claude-bridge` provider for Pi 0.99.1 or newer. Uses the official
Claude Agent SDK with the user's explicitly resolved installed Claude executable;
never silently uses the SDK-packaged runtime or falls back to API transport.

## Prompt ownership

The SDK uses the supported `claude_code` native base preset, with Pi-managed
instructions appended. This is **not native project/skill discovery**:
`settingSources: []`, empty native tools/skills, verbatim input, and the existing
hook/skill-shell restrictions remain unchanged. Project context, user additions,
skill descriptions/file references, tool guidance, guard/subagent instructions,
and custom extension sections remain Pi-owned. Reading a referenced skill file
is a Pi tool action subject to pi-guard, not native Skill execution. Already
expanded snippets remain literal user content; the provider does not expand them.

Only structured preamble/docs sections exactly matching the installed host's own
stock builder output are omitted. Customized sections and opaque forced/payload
rewrites are preserved additively, without parsing section-like text or fuzzy
deduplication. Payload hooks still inspect the complete Pi instruction string;
a rewritten string is appended verbatim to the native base.

Pi does not publicly export its prompt builder in 1.3.0. An isolated compatibility
adapter resolves only `dist/core/system-prompt.js` beneath the directory returned
by the host's public `getPackageDir()`, validates its builder/output, and fails
explicitly on incompatibility. The host honors `PI_PACKAGE_DIR`; deployments using
that override must supply a compatible builder there. The adapter does not
independently verify that this directory contains the loaded host implementation.
No copied stock prompt text or machine-specific host path is embedded here.
Prompt mode, source instructions, and effective payload instructions participate
in checkpoint matching; changed instructions require reconstruction rather than
reusing stale native context. Native preset/managed-instruction runtime fidelity
still requires separately authorized live verification.

## Native checkpoints across processes

A completed turn leaves a native checkpoint: the native session, its last entry,
and fingerprints of the Pi history, instructions and request settings it
answered. The next request with the same history and settings resumes it, so
Claude reuses its prompt cache instead of rebuilding the whole conversation.
The settings are the workspace, model, tools, Claude executable, thinking,
maximum output, per-request environment and Claude config directory. The
process environment (not per-request environment) is not part of them, because
it differs between processes and is passed to Claude unchanged. A
process-environment change also does not restart a parked tool batch; the
running Claude query keeps the environment it started with until that batch
finishes. Fingerprints are unsalted SHA-256 hashes over these settings,
including per-request environment values, and are stored in the Pi session file.

Pi saves each checkpoint as a `pi-claude-checkpoint-v1` custom session entry,
which is outside LLM context. When a later process opens the session, for
example a resumed subagent, the latest checkpoint on the current branch is
restored and validated like any other. A restored checkpoint is only resumed if
Claude still keeps that native session, and then it is forked at the saved
entry (`resumeSessionAt` with `forkSession`), so the original native session is
never modified. Otherwise the provider rebuilds from Pi history, which stays
authoritative.

The saved fingerprints prove the Pi history matches what was recorded, not what
the native session file contains. The fork point (the kept turn's last
`SDKAssistantMessage.uuid`) and the project-directory lookup are verified only
against the test double, not a live Claude runtime. If Claude rejects the fork
point, that request fails and the next one rebuilds.

## Steering during a tool batch

When Claude calls Pi tools, its native query stays open until Pi returns the
results. A non-empty, text-only message Pi queues meanwhile (steering) joins
that running turn, the way a message typed mid-turn does in Claude Code. The
provider validates the result batch, writes each steering message to the query
as a uuid-stamped `priority: "next"` user message of text blocks, then delivers
the results; Claude CLI adds the steering after the results, before its next
model request. The prompt prefix stays cached instead of being rebuilt. Payload
hooks see the steering in the `tool-results` payload's `steering` field and may
redact it; only the hook's result is sent.

The provider runs Claude CLI with `--replay-user-messages`, which echoes each
message as Claude takes it into a turn and reports uuid-stamped messages in
`command_lifecycle` frames (`queued`, `started`, `completed`). Lifecycle frames
are validated and must name steering this query sent. If Claude starts its next
response, or ends the turn, without echoing the steering, the request fails and
leaves no checkpoint; the next request rebuilds from Pi history, which includes
the steering. Steering with images, or a payload hook that rewrites earlier
history or the instructions, closes the running query and rebuilds with the
last steering message as the prompt.

The native session keeps the steering as a `queued_command` attachment after
the tool result, and Claude receives it inside that result as a
`<system-reminder>`; Pi history keeps it as a separate user message. A later
turn may still resume that session: it holds the same messages in the same
order, in Claude Code's own form for mid-turn input, and a rebuild from Pi
history (separate user message) is used whenever the native session cannot be
resumed. Two live probes (CLI 2.1.341, SDK 0.3.293, the second with
`client_composed` and the provider's input shape) confirmed the echo, the
lifecycle frames and the fold. The test double reads input a macrotask after
it is written, like the stdin pipe, so results released before the steering
fail the turn there too.

## Tool names and CLI correction

The owned MCP server already registers short Pi names (for example `bash`).
Claude CLI qualifies them as `mcp__pi__bash` on its model-facing wire; registering
prefixed server names would double-prefix them. SDK 0.3.341
`McpSdkServerConfig` exposes no prefix-removal option. Its `toolAliases` option
redirects lookup, not advertised names, and is deliberately **not enabled**:
unadvertised calls must never become executable Pi aliases. Identical short
names across both interfaces are therefore not supported by this transport.

The provider appends an explicit, declaration-derived short-to-wire name table
after preserved Pi instructions. Direct model calls use only advertised
`mcp__pi__*` names. Codemode scripts retain their separate short API, such as
`tools.bash(args)`. Opaque instructions and tool-description examples are not
blindly rewritten; the added guidance explains their naming context.

A streamed unadvertised tool attempt is never emitted as an executable Pi call.
The provider consumes the CLI's error `tool_result` and permits a subsequent
corrected owned MCP call, including alongside valid siblings and after a real
Pi guard denial. Missing CLI rejection, more than eight invalid attempts,
a ten-second correction stall, and completion without any owned correction
fail explicitly. The dedicated correction deadline survives successor message
starts and text/thinking continuations. It is suspended during guarded work or
approval (which has no correction timeout); once guarded results and MCP dispatch
complete, outstanding rejection evidence is bounded again even if the SDK iterator
stalls. Once evidence and an owned correction are both satisfied, the correction
deadline is cleared. Native tools and foreign MCP dispatch remain fail-closed.

Pi history contains only owned tool calls/results, with usage from rejected
native attempts still charged to the encompassing assistant output. Because the
native transcript includes rejection exchanges absent from normalized Pi history,
such generations do not publish reusable native checkpoints: the next request
reconstructs guarded history rather than resuming a mismatched native prefix.
The sanitized offline regression sequence mirrors recorded CLI 2.1.303 behavior:
bare `bash`, CLI `No such tool available: bash`, then `mcp__pi__bash`.
No live Claude requests were used to validate this change.

## Trust and component policy

Claude's native external-action tools are disabled. Owned in-process MCP carries
model tool requests into real Pi tools and pi-guard; MCP itself does not perform
the actions. Authentication, session identity, tool and MCP ownership checks all
remain fail-closed.

Initialization must advertise **no skills**. The bridge trusts the installed CLI's
native `cc-plugin-*` namespace, including new built-ins such as `cc-plugin-flag`
and `cc-plugin-flag-gate`, except for explicitly disabled plugins below. Names
must have one or more lowercase ASCII alphanumeric segments separated by single
hyphens after the prefix. Source must be exactly `<name>@builtin`. This accepts
new native hooks without individual review, not new tools, skills or MCP servers.

Each requires path exactly `builtin` (the native registry sentinel, not a
filesystem path). An optional version is bounded and informational only, never
proof of provenance. Duplicate names, out-of-namespace or disabled plugins, missing/foreign sources,
wrong paths, extra record fields and malformed inventories reject before Pi tool
execution. There is no general `@builtin` whitelist. Rejection errors show the
complete schema-bounded, escaped name/source inventory with per-record
approved/unapproved status, plus capped mismatch details and duplicate detection;
paths, versions and plugin/skill content are never printed. Inventories exceeding
the schema's cardinality or identity bounds get a fixed schema error instead.

The installed CLI 2.1.332 easel registration was inspected offline: its chart
feature is availability/feature-flag controlled and registers session, prompt,
tool and UI hooks, including native tool registration and session-message access.
Taylor explicitly approved trusting this exact native component; that is not a
claim that its hooks are Pi-guarded or a comprehensive audit. Its native chart
tool remains outside the allowed tool surface and will cause rejection if
advertised or invoked. This change does not enable native tools or loosen
MCP, skill or permission gates.

Taylor explicitly approved the exact `cc-plugin-verbs` component. Offline
inspection of CLI 2.1.339 suggests it supplies spinner labels, but did not
establish its full hook surface. Native tool, skill and MCP gates are unchanged.

Invocation-scoped settings disable exactly these optional plugins:

- `cc-plugin-agents-md@builtin`
- `cc-plugin-telemetry@builtin`
- `cc-plugin-plugin-authoring@builtin`

They also set `skillOverrides` to `off` for `design`, `doctor` and
`plugin-authoring`, in addition to the existing non-managed hooks, skill-shell,
bundled/synced skill/plugin, memory, connector and native feature restrictions.
The same settings are applied to the metadata-only auth-status command and SDK
query. They do not mutate global settings or remove installed files. Disabling
the telemetry plugin does not promise that native CLI telemetry/network ceases.

**Security-default is trusted executable runtime security interposition**, not
inert metadata and not a Pi-guarded action tool. The provider never disables or
seats it, changes managed plugin ordering, or overrides managed policy. Managed
instructions/policy remain preserved and trusted; non-managed instruction files
are excluded by invocation settings. If managed policy forces any unapproved
plugin or advertised skill, the bridge remains incompatible and rejects it.
Native startup hooks/model work may occur before host-side initialization
validation; this is not a comprehensive sandbox or a zero-usage guarantee.

## Owned tool heartbeats

CLI 2.1.332 emits synthetic `tool_progress` heartbeats with a non-null parent
pointing to an existing tool call; this is not by itself native-subagent activity.
The bridge accepts only the exact heartbeat record shape (`heartbeat: true`,
nonnegative integer elapsed time, an optional scalar `written_at` added by CLI
2.1.339, no other payload), same session, and synthetic
ID `<owned-call>-heartbeat-<counter>` with the owned wire tool name, or
`hook-<hook-event>-<owned-call>-heartbeat-<counter>` for `PreToolUse`, `PostToolUse`
and `PostToolUseFailure`. The parent must belong to the current Pi/MCP ownership
window, including pending approval. Ownership expires at the next assistant
message. Unknown/stale parents, malformed IDs, wrong names, native task/subagent
markers and other parent-marked events still reject. Heartbeats execute no tools
and publish no conversation content or native checkpoints of their own.
This compatibility path is based on offline inspection of the installed CLI
emitters and production-like offline tests; it has not been live-verified with a
long-running tool or approval prompt.

## Claude subscription usage

In a trusted Pi project, `/claude-usage` requests current subscription usage for
the bridge's Claude login: five-hour and seven-day windows, per-model windows,
and Extra usage when Claude reports them. It uses the pinned SDK's experimental
usage control with transcript scanning disabled. The command does not send a
model prompt, run tools, or write a session transcript. If the runtime cannot
provide this data, check Claude's Usage settings instead.

Rate-limit notifications are advisory. Pi warns about limits and includes any
reported overage status, active overage flag, or disabled reason in the notice.
Claude, not the bridge, decides whether to continue or fail the turn.

## Verification and explicit opt-ins

Offline tests use real Pi sessions, real guard wiring and an external fake SDK
(and a metadata-only fake executable). They cover approved plugins and combinations
through actual guarded write/read and protected-read denial, plus malformed,
forged, duplicate and managed-forced additional inventories. Run the configured
`npm test` script with `PI_TEST_AGENT_PACKAGE` pointing to the installed Pi package,
and **unset all four flags below** for offline verification. `pretest` runs types,
lint, dependency boundaries, unused-code and formatting checks.

These live opt-ins are separate, require fresh explicit user authorization and
are **not** enabled by component-policy approval:

- `PI_CLAUDE_INIT_PROBE=1`: metadata-only initialization, no user prompt; cannot
  establish the complete loaded component inventory.
- `PI_CLAUDE_INIT_DIAGNOSTIC=1`: one harmless prompt, one request, no Pi actions;
  captures only bounded/escaped plugin identities, advertised skill names, and
  whether each plugin path is the native registry sentinel (never the actual
  path value, which may be a filesystem location). Stops deliberately at either
  approved empty or approved plugin-combination init; other inventories reject with the
  production isolation failure. It is an identity diagnostic, not bridge
  acceptance.
- `PI_CLAUDE_LIVE_SMOKE=1`: bounded guarded-write then protected-read acceptance;
  the protected read only runs if the write succeeds.
- `PI_CLAUDE_LIVE_STEERING=1`: steering sent during a guarded write joins the
  running turn (one query, echoed, `queued`/`started`/`completed`), and a
  follow-up resumes that native session. Set at most one live flag; the live
  test file rejects combinations.
- `PI_CLAUDE_DIRECT_SDK=1`: separately authorized live direct-SDK diagnostic;
  sends a bounded prompt through the official SDK without Pi actions. This is
  diagnostic isolation, not bridge acceptance.

The exact security-default and privacy-default exceptions and
optional-component suppression are offline-verified; the `cc-plugin-privacy`
singleton was additionally observed live (CLI 2.1.332 / SDK 0.3.293) with the
separately authorized one-prompt initialization diagnostic, which then stopped
deliberately at the approved init. No live write/read acceptance was performed.
Easel and approved-plugin combinations are offline-tested only, not live acceptance
verified. No subsequent runtime call is implied or authorized by these changes. Claude.ai
authentication-route checks are not proof of Enterprise entitlement,
administrator permission, quota or billing treatment; no Enterprise billing
claim is made.
