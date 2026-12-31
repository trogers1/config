# Phase 4 contracts: protocol, exec spec, and layout

The wire and file contracts Phase 4 builds against, from decisions D24–D33 in
the [main plan's register](../harness-agnostic-guard-server.md#phase-4-design-decisions).
The TypeBox schemas in `modules/protocol.lib/` are the source of truth. This
document says what they mean and why. `npm run generate:protocol-schema`
emits them as JSON Schema under `schemas/protocol/`, so the Rust clients
(`guard-exec`, the Tauri core, and the Phase 5 shims) validate the same
contract. A test fails if the emitted files are stale.

Phase 4 is cooperative (D1). None of these contracts claims containment, and
Phase 6 changes only the principal: the socket owner, the store owner, and the
added cdhash check.

## Transport (D25)

- Two Unix stream sockets: `run/request.sock` for harness adapters and
  `guard-exec`, and `run/admin.sock` for approvers. The daemon creates
  `run/` with mode 0700 and each socket with mode 0600. At start it removes a
  stale socket only after a connect to it fails.
- The state root must already exist, be owned by the daemon's uid, and be
  mode 0700; an existing `run/` must be a real directory with the same owner
  and mode. The daemon refuses anything else instead of repairing it. A path
  at a socket location that is not a socket is never deleted, a socket that
  accepts a connect is a live daemon (start refuses), and a socket path of 104
  bytes or more (macOS `sun_path`) fails at start.
- `daemon/main.ts --config <absolute daemon.json path>` is the entry point.
  Once both sockets are bound it prints one JSON line on stdout,
  `{ "event": "ready", "epoch", "requestSocket", "adminSocket" }`; logs are
  JSON lines on stderr (a code, and a detail that may hold an error's text
  and paths, but never a frame's contents). SIGTERM or
  SIGINT removes the sockets and exits 0; a failed start prints a `fatal`
  line (`code` is the error class name) and exits 1. A client that half-closes
  has ended its session.
- Handshake: on accept the daemon reads the peer from the kernel and refuses
  (one `peer_not_authorized` error frame, then close) a peer whose uid is not
  the daemon's, or, on the admin socket, whose executable realpath is not in
  `daemon.json`'s approvers (resolved on every accept). It then waits
  `limits.handshakeTimeoutMs` for the `hello`; a late or non-hello first frame
  gets `handshake_required`. After the hello it reads the peer again and
  requires the same audit token. It answers `welcome` with the per-start
  epoch, the package version and the mode. After an error frame the daemon
  discards further input and destroys the socket within 2 s.
- Connection slots: each socket has a fixed number (`limits.approverConnections`
  on admin, `limits.requestConnections` on request). A connection takes one
  after its peer is authorized, so refused peers never count, and frees it
  when it closes. A connection with no free slot gets `too_many_approvers`
  (admin) or `too_many_connections` (request), then close. After the welcome
  an approver receives `approver.snapshot` with the pending `asks`, the live
  `sessions`, the profile `store`'s status and the `sandbox`'s. Then it
  receives `ask.added`, `ask.resolved`, `session.added`, `session.updated`,
  `session.ended`, `store.changed` and `sandbox.changed` as they happen; adapters on the request socket never
  receive these events.
- Output bound: when a connection's unsent output passes
  `limits.unsentOutputBytes`, the daemon destroys it without an error frame (a
  peer that does not read could not receive one) and logs
  `unsent_output_limit`. Other connections are unaffected.
- Requests: after the welcome, each frame is validated with `parseMessage`
  for the connection's role. Handlers run concurrently, and a response is
  written when its handler settles. A request id that is still outstanding
  gets a `duplicate_request_id` error frame carrying that `requestId`, then
  close; once the response is written the id may be reused. A handler
  receives the request and its connection: the role, the peer identity read
  at accept, and the daemon's services (the store, and the registry and audit
  log once they exist). It resolves with a response, a failed one for any
  expected failure; a handler that throws is reported as `internal_error`,
  never as a method's own code. Every method is built.
- Frames are a u32 big-endian byte length, then that many bytes of UTF-8
  JSON. A frame over 1 MiB, invalid UTF-8, invalid JSON, or JSON that fails its
  schema gets one `error` frame with a specific code, and the daemon then
  closes the connection. The daemon never guesses at a malformed request.
- The daemon learns the peer's uid, pid, start time, and audit token from the
  kernel on accept (D24, `guard-peer`). Nothing a client sends about its own
  identity is trusted. The daemon's obligations:
  - Call `peer_identity` synchronously in the accept handler, before reading
    any frame. It reads the audit token, the process record and executable
    path, then the token again, and fails unless the tokens are identical.
  - Never look a peer up again by pid. `LOCAL_PEERPID` and `LOCAL_PEERTOKEN`
    describe the socket's last user, and the token is built from whichever
    process holds that pid when it is read. Later checks use the
    `ProcessIdentity` `peer_identity` returned, for example as `ancestry`'s
    expected identity.
  - Call `peer_identity` again after `hello` and require a byte-identical
    audit token, or close the connection. Every exec gets a new pidversion,
    so a client that execs between connect and `hello`, or a different
    process that used the socket since accept, is rejected. This is
    intended.
  - A failure is a refusal, never a fallback. If the socket's last user has
    exited, the token read fails with `EINVAL`, reported as
    `socket_option_failed`.

## Handshake

The first frame on any connection is `hello`:

```text
{ "type": "hello", "protocol": 1, "role": "adapter", "client": { "name": "pi-guard", "version": "0.1.0" } }
```

`role` is `adapter` or `exec` on the request socket and `approver` on the
admin socket. Any other role on a socket is refused. The daemon replies:

```text
{ "type": "welcome", "protocol": 1, "epoch": "<128-bit hex>", "daemon": { "version": "0.1.0", "mode": "cooperative" } }
```

`client.name` and `client.version` are at most 256 characters each; the
daemon audits and logs them. `mode` is `cooperative` or `dev` (D17, D33). A
different `protocol` gets `error` `protocol_mismatch` and the connection
closes. Every protocol violation ends a connection the same way: one `error`
frame with a connection error code (`connectionErrorFrame` builds it and
refuses any other code), then close. A full request socket answers
`too_many_connections`; a full admin socket, `too_many_approvers`. `epoch` is random per
daemon start; every approval, ticket, and pending request belongs to one
epoch, so nothing survives a restart (D21).

## Messages

After the handshake the client sends requests and the daemon sends responses
and events:

```text
{ "type": "request", "requestId": 7, "method": "call.request", "params": { } }
{ "type": "response", "requestId": 7, "ok": true, "result": { } }
{ "type": "response", "requestId": 7, "ok": false, "error": { "code": "unknown_session", "message": "…" } }
{ "type": "event", "event": "call.resolved", "data": { } }
```

`requestId` is a client-chosen non-negative integer, unique among that
connection's outstanding requests. A duplicate outstanding id is a protocol
error. Each method's params, result, and error codes are one TypeBox schema
per method. Error codes are a closed union, so a client can switch on them
exhaustively.

### Adapter methods (request socket)

- `session.register { posture?, harness, harnessVersion, startupCwd }` returns the
  session id, root, profile, parent session, posture, and revisions. One
  session per process (its pid plus start time, never a bare pid): closing
  the connection that registered it ends the session and denies everything
  pending, and a second registration from a process with a live session is
  refused. The root is `startupCwd` resolved by the daemon (D18).
  The parent (D30) is the nearest live session among the ancestors of the
  process the kernel identified at accept; the client names no parent. A
  child inherits the profile its parent is under when the child registers,
  not a directory-glob match, and keeps it: a store change never re-selects
  it, and a store that no longer defines it blocks the child's calls. A
  parent whose engine is in a failed configuration, or has not yet adopted
  the store's current revision (its engine adopts a store change on its next
  call), has no profile to hand on: the child is refused with
  `store_unavailable`, never given another profile. A child gets its
  parent's posture.
  The optional `posture` (D14) is `deny` or `off` (no posture); a child gets
  the stricter of it and its parent's, so a child never loosens its parent.
  `allow` is refused with `posture_not_permitted` before anything is
  recorded: it needs proof that no guard-exec launched the session, and the
  daemon records no guard-exec roots until `exec.redeem` does.
  Residual: a descendant whose parent has exited is reparented to launchd, so
  no live session is among its ancestors and it registers as top-level. A
  cooperative agent does not do this; the lineage tests pin the behavior.
  `harness` is a label for
  display and mapping, not an identity: it selects the daemon's own mapping
  (today only `pi`), which derives the agent directory from the configured
  `home`, so a client never supplies its own directories. An optional
  absolute `agentDir` param (at most 1024 characters) reports the client's
  own agent directory: it only adds a deny for its `auth.json` (P-1) and
  never grants a read, so a false one gains nothing. The root is the
  `realpath` of `startupCwd`, and must be a directory. A top-level session's
  profile is the directory-glob match for its root, else the store's default
  profile, both read from the one source the store verified; after a store
  change its engine re-selects by the same rule. The profile a register
  answer, `session.status` and a session view report is the one the
  session's engine is under when read. While `revisions.policy` is `null`
  that profile means nothing: a failed configuration reports the engine's
  fallback name, under which every call is blocked. Revisions are
  `{ policy, posture }`, read when used: `policy` is the revision of the
  source the session's engine adopted from the store (the store's revision
  hash), `null` while its configuration is invalid, which no call or ticket
  matches; `posture` starts at `"0"`. A top-level session's posture is the requested one, else `null`. `harness` and `harnessVersion` are at
  most 256 characters and `startupCwd` at most 1024. A failed registration
  answers with one of these codes, besides `internal_error`:

  | Code                         | Meaning                                                                                                                                                |
  | ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
  | `session_already_registered` | This process already has a live session.                                                                                                               |
  | `session_root_invalid`       | `startupCwd` does not resolve to a directory, or the session's view, with the longest profile name, would outgrow its share of an approver's snapshot. |
  | `harness_unsupported`        | The daemon has no mapping for the `harness` label.                                                                                                     |
  | `store_unavailable`          | The profile store is failed, or a child's parent has no profile to hand on; the message carries the diagnostic.                                        |
  | `lineage_unavailable`        | The ancestry walk failed. The daemon refuses and never treats the session as top-level, which carries more authority (D14).                            |
  | `posture_not_permitted`      | The registration asked for the `allow` posture, which registration cannot grant yet (D14).                                                             |

- `call.request { callId, operation, owner }` returns either
  `{ state: "decided", decision, message, rewrittenOperation? }` or
  `{ state: "pending", askId }`. A pending call is later resolved by the
  `call.resolved` event. `operation` is the core `Operation` schema;
  `owner` is the P5 `ToolOwner`. `callId` is unique per session; a reused
  `callId` is an error, not a replay. The store's policy revision and the
  session's posture revision are read as the request arrives: a decision
  reached after the posture changed, or an allow reached after the session's
  engine adopted another policy (or under a failed store's `null`), is
  denied and recorded denied.
- `call.cancel { callId }` denies the call if it is still pending (D19). It is
  idempotent for a call that has already resolved.
- `call.begin { callId, operation }` runs at the start of `execute()` (P5). It
  succeeds only if the call was allowed and has not begun yet, the operation
  is identical to the one decided, and the policy and posture revisions are
  unchanged. The policy revision is checked against the store's verified
  revision now (a failed store matches nothing), not the one the session's
  engine last adopted, so a store change refuses an earlier decision before
  the session's next `call.request`; `exec.redeem` checks the same. A shell call receives its single-use `execTicket` here. Any
  mismatch denies, with the reason. A shell call is refused with
  `sandbox_unavailable` until the [self-check](#sandbox-self-check-b6) has
  passed; it stays decided, so the same call can begin after a later pass.
- `call.finish { callId, exitCode }` is sent after `guard-exec` exits, once per
  begun shell call, and returns `{ sandboxDenials }`: see
  [Denial reporting](#denial-reporting-b6-d32). `exitCode` is 0 to 255, or
  `null` when a signal ended the run. The session is the connection's own, so
  no session id is sent. It retires a ticket the call never redeemed. Its
  codes, besides `internal_error`: `unknown_session`, `unknown_call`,
  `call_not_begun`, `call_not_shell` and `call_already_finished`.
- `session.status {}`, `session.explain { operation }`, and
  `session.prompt {}` return the status line, the explanation, and the
  rendered prompt section. The text of a user's prompt file is the store's
  reviewed copy for the source the session's engine is on: the declared path
  is only a name, and the daemon never opens it. A prompt file shipped with
  the package (a package-relative path) is read from the package. When the
  copy is missing, changed or unreadable, the section says in one fixed line
  that the prompt file is unavailable and is otherwise complete. The request
  succeeds, the rules still apply and the session lives on; the declared path
  and the reason are logged on stderr as `prompt_file_unavailable`, never
  sent to the adapter, and approvers see `promptUnavailable` on the session's
  view (below). A session logs a
  failure once, however often it prompts, until a prompt file is read again
  or the failure's message changes. (Pi's in-process engine still fails the section with the file's
  error.)
- `session.openUi { view }` asks the approvers to show a view (profile
  selection, authoring, posture, audit). It returns once the request is
  queued; a change the view makes to the session arrives as a
  `session.changed` event. Resolving it changes nothing yet: the views that
  change a session are the trusted UI's (M6).
- `posture.set { posture }`: `deny` and `off` apply at once, and `allow`
  queues an approval (D14). Strictness runs `deny`, no posture (`off`),
  `allow`, so `off` from `allow` tightens. A session's posture is capped by
  every live ancestor's: a looser request is refused with
  `posture_exceeds_parent`, and once its parent has ended a session may
  only tighten. A change that tightens a session cascades, in the same tick,
  to each of its live descendants at any depth, including one whose
  intermediate parent has ended (each session records its ancestors' ids at
  registration, off the wire): each becomes the stricter of its own posture
  and the new one. A descendant already at least as strict is untouched (no
  revision bump, record or event), and loosening never cascades. Every
  change is recorded (`posture.changed`, whose `cascadedFrom` names the
  ancestor whose change tightened it, `null` for the session's own
  request, and absent only on a version 1 record written before the field
  existed) before any is applied; a record
  that cannot be written applies nothing, to the session or any descendant,
  and fails the request with `internal_error`. Each changed session's
  posture revision is bumped, so its decided calls, unredeemed tickets and
  pending `allow` go stale, and it is reported (`session.changed`) once
  everything is applied. An approved `allow` applies only if no live
  ancestor's posture is now stricter. A session registering after a cascade
  inherits the tightened posture.
- **`session.changed`.** The daemon sends it to the connection that
  registered the session whenever the session's profile, posture or
  revisions differ from what that connection was last told; the
  registration answer is the first report, and an unchanged state sends
  nothing. Each approver receives `session.updated` with the session's view
  at the same moments, and also when the view's `promptUnavailable` changes:
  whether the last prompt section the session was given said its prompt file
  is unavailable (`false` before the first). The owner gets no event for
  that, because its prompt section already says so. It is sent when it
  changes, not on every prompt. When `session.changed` is sent:
  - a posture change, once it is audited and applied: before the answer to
    a `deny` or `off`, and when an approver's allow applies a pending
    `allow`;
  - a store change, or the store failing or recovering, when the session's
    engine adopts it, which is on the session's next `call.request`,
    `session.prompt` or `session.explain`, not when the store commits
    (`session.status` renders what the engine last adopted and refreshes
    nothing). Until then the session is still reported under what it last
    adopted, though `call.begin` and `exec.redeem` already check the
    store's revision. A change adopted on the way to an ASK is sent before
    that ASK's `ask.added`.
    It is a notification: a failed send is logged and changes no decision,
    an ended session reports nothing, and a session is told only of its own
    changes: a parent's change reaches a child only when it changes the
    child's posture (a cascade, above), and then as the child's own change.

### Sandbox self-check (B6)

The daemon runs `<guardExecPath> --self-check` when it starts, without holding
back `ready`, and no shell call can run until it passes. Everything else works
whatever the result.

- **What waits.** A shell `call.request` waits for the first check, for at most
  `sandboxCheckTimeoutMs`; a cancel or a closed connection ends the wait. After
  a failed check it is denied with the reason, before any ASK. `call.begin` of
  a shell call is refused with `sandbox_unavailable` before the call is marked
  begun. `exec.redeem` needs no check: no ticket exists. Other calls never wait.
- **What a pass is.** Exit 0 and a report on stdout that fits 64 KiB, matches
  the schema, and names every expected check as passed. A test compares the
  expected ids with those the real `guard-exec` reports. Anything else fails,
  with its own code: `check_not_started`, `check_timed_out`, `check_exited`,
  `report_too_large`, `report_invalid`, `report_contradictory`,
  `report_incomplete`, `check_failed`. A pass is recorded before Bash opens;
  one that cannot be recorded is `result_unrecorded`, and Bash stays shut.
- **What each side is told.** The agent's reason names the failed checks and
  says what happens next: Guard runs the check again by itself, or a user must
  fix the problem. It has no path and none of the child's text; that goes to
  the audit log, bounded and escaped. Approvers get the
  status, `{ status: "checking" }`, `{ status: "usable" }` or
  `{ status: "failed", code }`, in `approver.snapshot.sandbox` and in a
  `sandbox.changed` event for each change. `checking` occurs only before the
  first result.
- **Running it again.** An approver sends `sandbox.check {}`, which joins a
  running check and answers with the status it leaves. A `call.finish` with
  exit code 71, which sandbox-exec gives when it cannot apply a profile, also
  runs it, at most once per `sandboxRecheckIntervalMs`, since any command can
  exit with 71. While a later check runs, Bash stays as the last one left it.
  One check runs at a time. Closing the daemon kills a running one, with its
  children, and records no result. A daemon that is itself killed (SIGKILL)
  does not end a running check, which ends by itself.
- **Running it again by itself.** After `check_not_started` or
  `check_timed_out`, which say nothing of the sandbox, the daemon runs the
  check again `sandboxRecheckIntervalMs` after the failure, until one ends
  another way. Bash stays shut meanwhile, and each result is recorded. A check
  started another way takes the waiting one's place. After every other code,
  `check_failed` and `result_unrecorded` included, Bash stays shut until an
  approver's `sandbox.check` or a restart.
- **It vouches for one binary.** The check means something only if the adapter
  runs the same `guard-exec`. M8 must take the path from the same owner as
  `guardExecPath`. Each check's audit record names the path it used. A dev
  daemon's `guard-exec` is in the checkout, so a session allowed to write there
  could replace it.

### Denial reporting (B6, D32)

`call.finish` says what the kernel sandbox denied the run. It explains a
failure and is advisory: it never decides anything, and Bash runs without it.

| `sandboxDenials`                        | Meaning                                                                                      |
| --------------------------------------- | -------------------------------------------------------------------------------------------- |
| `{ status: "none" }`                    | The run succeeded, or it failed and the kernel denied it nothing worth naming.               |
| `{ status: "reported", denials, more }` | 1 to 20 distinct denials, escaped, in the order they came; at least `more` others were seen. |
| `{ status: "unavailable" }`             | None was seen, but one may have been missed.                                                 |

- A success answers at once. A failure waits 150 ms for late denials.
- **One stream.** The daemon keeps one `log stream`, which accepts only
  messages from the kernel's Sandbox extension: another process of the same
  user can log the same text. A denial is a run's only when the last line of
  its message is exactly that run's tag, because a sandboxed process chooses
  its file names, and a name can hold a newline and another run's tag.
- **Truncation.** macOS cuts a log message at about 1 KB, and a long path can
  take the tag with it. Such a denial is attributed to nobody: every run being
  recorded then becomes incomplete, and answers `unavailable` instead of
  `none`. A `reported` list may be incomplete for the same reason. The cut
  text is not recorded or shown.
- **Gaps.** A run begun before the stream attached, or active when it ended or
  printed an overlong line, is incomplete in the same way. The stream starts
  again after 1 s, doubling to 60 s. `call.begin` does not wait for it.
- **Bounds** (`daemon/denialMonitor.ts`, `daemon/denialStream.ts`): 16 Ki
  characters a line, 100 distinct denials a run, and 1024 runs. Past that, the
  oldest run of the session with the most is dropped. A run is also dropped when its session ends or its call leaves the
  call table.
- **The command chooses the names.** A denial holds file and process names the
  sandboxed command picked, so its text is untrusted. M8 must present denials
  as data, never as advice to widen access.
- **No stream outlives the daemon.** A shell holds the stream and ends it when
  its stdin closes, which happens however the daemon ends, SIGKILL included.
- A run's `/bin/zsh` reads the user's `.zshenv`, so what its commands are
  denied is in the run's report too.

### Exec method (request socket, role `exec`)

- `exec.redeem { ticket }` returns the `ExecSpec`. A ticket is 256 random
  bits, issued by `call.begin`, used once, and bound to the epoch, session,
  call, operation, and revisions. The daemon also requires the session's
  harness process among the redeeming peer's ancestors (D32). A second redeem,
  a ticket from another epoch, an unrelated peer, or a cancelled call each get
  a specific error. The adapter waits for `guard-exec` to exit and reports the
  result through the host as usual.
- **`guard-exec` CLI.** `guard-exec --ticket <ticket> --socket <absolute path>`.
  The adapter supplies the request socket's path (derived from the state root
  by `guardLayoutFor`); `guard-exec` reads no `HOME` or environment override,
  because one would be attacker-controlled. A relative `--socket` is refused.
  It connects as role `exec` (one timeout of 10 s covers connecting and the
  handshake, and another the request with its reply), redeems the ticket,
  validates the returned spec with the same parser as every other `ExecSpec`,
  and closes the connection **before** it execs, so the command inherits no
  daemon fd.
- **Failure before the command runs:** exit 125, nothing on stdout (it belongs
  to the command), and one JSON line on stderr:
  `{ "ok": false, "error": { "code": <code>, "message": <text> } }`. The
  codes:
  - the daemon's own code, verbatim: a response failure of `exec.redeem`
    (`ticket_invalid`, `ticket_used`, `peer_not_authorized`,
    `call_cancelled`, `stale_revision`, `unknown_session`,
    `internal_error`), or a connection error code (`protocol_mismatch`,
    `handshake_required`, `malformed_frame`, `frame_too_large`,
    `invalid_message`, `role_not_allowed`, `peer_not_authorized`,
    `too_many_approvers`, `too_many_connections`, `duplicate_request_id`,
    `unknown_method`, `internal_error`);
  - from the client (`ClientError::code()`): `client_info_invalid`,
    `daemon_unreachable`, `daemon_closed`, `daemon_timeout`,
    `daemon_io_failed`, `daemon_reply_invalid`, and `frame_too_large` or
    `protocol_mismatch` when the client found the problem itself;
  - `usage` for any other argv, and `socket_path_invalid` for a relative
    `--socket`;
  - the returned spec is refused: `spec_malformed`, `spec_unsupported_version`,
    `spec_empty_argv`, `spec_relative_path`, `spec_unnormalized_path`,
    `spec_nul_byte`, `spec_empty_mach_service`, `spec_mach_service_wildcard`,
    `spec_duplicate`, `spec_invalid_log_tag`,
    `spec_java_tool_options_without_flag`, `spec_java_tool_options_mismatch`;
  - while preparing the run: `host_relative_path`, `session_root_unavailable`,
    `cwd_unavailable`, `exec_failed`.

### Approver methods (admin socket)

On connect, the daemon checks the peer's uid and executable path against
`daemon.json`'s approver list (Phase 6 adds the pinned cdhash, D3, D29). Up to
4 approvers may be connected at once. Each receives an `approver.snapshot`
event, then `ask.added`, `ask.resolved`, `session.added`, `session.updated`
(see `session.changed` above), `session.ended`, `store.changed` and
`sandbox.changed` (see [the self-check](#sandbox-self-check-b6)) events.
`sandbox.check {}` runs the self-check again and returns `{ sandbox }`.

- **Store status.** The snapshot's `store`, and the `store` of each
  `store.changed`, is `{ status: "usable", revision }` or
  `{ status: "failed", code }`, with the codes listed under
  [the daemon's store](#the-daemons-store-daemonguardstorets). A failure's
  diagnostic names paths, so approvers are not sent it: it is in the audit
  log (`store.failed`).
  - `store.changed` is sent once per change: usable to failed or back,
    another revision, or another failure code. A commit, import or restore
    the daemon makes is sent at once; for an ASK's save that is before its
    `ask.resolved`. One that replaced the source and then failed is
    inspected, and sent, before its error is thrown.
  - Nothing watches the files. A change made outside the daemon is sent when
    something next reads the store: an approver connecting, a registration,
    or a session's call, prompt or explanation.
  - A connecting approver has the current status in its snapshot. If reading
    it finds a change, only the approvers already connected are sent the
    event.
  - A failure or recovery that cannot be audited is not sent: whatever read
    the store fails (a connecting approver gets `internal_error`). A failed
    audit write fails the log until the daemon restarts, so every later use
    of the store fails too. The restarted daemon reports the state it finds
    in each approver's snapshot, with no `store.recovered` record.

- `ask.decide { askId, choice, viewRevision, attestation }`, where `choice` is
  `deny`, `allowOnce`, or `save` with the reviewed rule edits. `viewRevision`
  must match the view model the approver showed, or the decision is refused as
  stale. `attestation` is `{ kind: "localUiTouchId" }`, the only kind built in
  Phase 4; a later phone attestation carries a signature the daemon verifies.
  The first valid decision wins, and the others get `already_resolved`.
- A `save` whose rule edits include a Bash rule with `sandbox: "off"` (a
  command that runs outside the kernel sandbox) is accepted only under an
  attestation that proves user presence: the local UI's Touch ID
  (`localUiTouchId`) or the enrolled phone's Face ID-gated Secure Enclave
  signature (D29). The daemon refuses it under any approver kind without
  biometric presence with `unsandboxed_rule_requires_user_presence` and
  leaves the ASK pending. The daemon enforces this (M7), not the schema:
  every attestation kind defined today proves presence, so the schema has
  nothing to exclude.
- A `save` commits all its edits in one write to the profile the session is
  on, then resolves the ASK, in one tick. A Bash, path or protected-path rule
  replaces the one with its identity; a custom-tool rule is appended. Saving
  is not approval: the call is decided again under the saved policy (D16),
  and is denied if that still leaves something to ask. A save is refused,
  writing nothing and leaving the ASK pending, as `stale_revision` when the
  policy or posture changed since the call was requested, and as
  `save_refused` when the ASK is not a call's, the profile is not the user's
  own, or the edits do not make a valid profile file. One save carries at
  most 64 edits (`maxRuleEditsPerSave`); more is an invalid message. If the
  rules were or may have been written but the ASK cannot then be resolved as
  a save, the ASK is withdrawn (the call is denied), the rules stay as they
  are on disk, and the answer is `internal_error`, whose message says so. The
  `ask.resolved` audit record of a save must carry `savedRevision`, the
  policy revision the save left the store at; the record of any other
  resolution must not.
- **Changing the store.** An approver reviews an import, a restore or the
  draft of one profile, then commits it:

  | Method                | Params                                                                                                            | Result                            |
  | --------------------- | ----------------------------------------------------------------------------------------------------------------- | --------------------------------- |
  | `profile.openDraft`   | `{ mode: "create" \| "edit", profile }`                                                                           | `{ draft, revision }`             |
  | `store.review`        | `{ change }`: `{ kind: "import", source, prompts }`, `{ kind: "restore" }` or `{ kind: "draft", draft, prompts }` | the review, see below             |
  | `profile.commit`      | `{ reviewId, expectedState, attestation }`                                                                        | `{ revision }`                    |
  | `store.reviewProfile` | `{ reviewId, profile }`                                                                                           | that profile's full change        |
  | `store.reviewPrompt`  | `{ reviewId, declaredPath }`                                                                                      | `{ declaredPath, before, after }` |
  | `store.import`        | `{ reviewId, expectedState, attestation }`                                                                        | `{ revision }`                    |
  | `store.restore`       | the same and `expectedBackupRevision`                                                                             | `{ revision }`                    |
  - The daemon holds the review, one per approver connection, and the commit
    installs exactly the source and prompt text it was made from. A new review drops the last
    one, even if the new one is refused. So do a successful commit, a
    `store_change_unrecorded` and the connection closing. A commit that wrote
    nothing keeps it, with one exception: one that failed after an unreadable
    source was set aside. The source is put back, but the move changed what
    pins it, so the answer (`internal_error`) says to review again.
  - **Drafts.** `profile.openDraft` answers a draft that creates a profile
    extending `profile`, or that edits `profile` as the user's own file
    declares it. The client edits its copy and sends it whole: the daemon
    keeps none, so there is no `edit` method, and a review checks all of it
    as untrusted input. A new draft declares no directory globs, since an
    approver has no startup directory. A new `name` renames the profile, and
    the names that refer to it in the file follow; a child session pinned to
    the old name is blocked, which the review's sessions show. A draft cannot
    delete a profile: import a source for that.
    - The review applies the draft to the source the store verified, and holds
      the whole resulting source and every prompt text. `profile.commit`
      installs those; the draft is not applied again. Comments and formatting
      outside what changed are kept, and so is a comment between a removed
      list entry and its comma.
    - `draft_refused` lists what is wrong, each issue after the section of the
      draft it is in (`bash: `, `customTools: `), or `general: ` when it is in
      none. Two rules of one identity are refused; rules that share a pattern
      and differ in scope are not. A draft that leaves out a custom tool the
      profile declares is refused, not read as deleting it. A draft
      with more entries than a profile may hold (`profileResolutionLimits`)
      is refused before it is applied. One that does not match the draft
      schema, such as a reserved name, is an `invalid_message`.
    - `unknown_profile` is a name the store does not have.
      `profile_not_editable` is a built-in, or a profile too large to edit:
      one whose draft is over half a frame (`reviewResponseBytes`), or which
      already declares more entries than a profile may hold, whether it is
      opened or a draft of it is reviewed. Import a source to change those.
    - A failed store, or a source that no longer loads, is `store_unavailable`
      to both methods. Only an import or a restore recovers it.
  - The review is computed from the sources, for a Pi session's runtime inputs
    at the daemon's home. It carries the store's `state`, what is replaced
    (`replaces`), the candidate's and the backup's revision, the default
    profile before and after, the directory globs when they changed, a summary
    of each profile whose resolved policy changes, each prompt file's change,
    the prompt path each profile declares itself, every live session's profile before and after (`null`
    where blocked), and how many ASKs are pending.
  - `store.reviewProfile` lists each added and removed rule as
    `{ rule, index }`, its place in the resolved section (the new one for an
    added rule, the old one for a removed one). Between rules of equal
    specificity the later one wins, so the UI must show where a rule lands.
  - **Prompt files.** An import's `prompts` is `[{ declaredPath, content }]`:
    the approver's client reads the files, as the user, and sends their text.
    There must be exactly one for each distinct path the source declares,
    spelled as declared (paths are never normalized). A declared path with no
    text is `prompt_missing`. Text for a path no profile declares, two texts
    for one path, text over 256 KiB (`maximumPromptFileBytes`) or not
    well-formed Unicode, a path over 1,024 characters, and more than 32
    prompt files (`maxPromptFiles`) are `prompt_refused`. The whole request
    must also fit one frame (1 MiB), so many large files cannot be imported
    together.
  - A draft's `prompts` may hold only the text of the path its own profile
    declares. With none given, the stored text of that path is kept; if there
    is no usable one, the draft is `prompt_missing`. Text for any other path
    is `prompt_refused`. Every other profile keeps its stored text, and one
    with no usable copy is listed as `missing`. The review lists all of them,
    and no declared path is opened or created.
  - The review's `prompts` lists each one either side has as `added`,
    `removed`, `changed` or `unchanged`, by the text a session would be
    given: a side with no usable text counts as absent. `missing` marks one
    the new source declares with no usable text, which only a restore, or a
    profile a draft does not edit, can have and which never blocks either. It
    means unusable at the review: if the stored copy becomes readable again, sessions are given that text, which
    was reviewed when it was imported. `store.reviewPrompt` answers the full text
    before and after, `null` for none. With `baseline: "none"` nothing is
    shown as before. A path the review does not list is `unknown_review`.
  - A change to the prompt text alone is a change to review and import. It
    keeps the source's revision, so it makes no decision stale, and it has no
    backup: a restore does not undo it. It sends no `store.changed`, though
    another approver's held review becomes stale.
  - What an approver's UI must do for prompt files: before it offers the
    commit, show the text of each `added` or `changed` one as
    `store.reviewPrompt` answers it; show both paths when the path a file
    resolves to differs from the declared one; and mark non-ASCII characters
    in a declared path.
  - What an approver's UI must not hide: a prompt file's change and `missing`;
    `baseline: "none"` means the store has
    no source to trust, so every profile shows as `added` and removals are not
    shown; `inheritedOnly` means the profile's own text did not change, only
    what it extends; `unsandboxedRules` counts Bash rules that run outside the
    sandbox, and `sandboxed: false` is a profile with no sandbox at all;
    `reorderedSections` can change a decision with no rule added or removed.
    Names, patterns and paths are sent as they are: the UI escapes them.
  - Every commit needs an attestation that proves user presence, as an
    unsandboxed `save` does. A review can be committed only by the method for
    its own kind of change; any other answers `unknown_review`.
  - A review over half a frame (`reviewResponseBytes`), or one in which any
    profile's full change is, is `review_too_large`. So is one in which a
    prompt file, before and after, is over three quarters of a frame
    (`promptReviewBytes`); two of the largest fit unless JSON escapes add
    much. Nothing is held, so what cannot be shown cannot be committed. The
    connection stays open.
  - Refusals that wrote nothing: `unknown_review`, `stale_review` (the store,
    the source it replaces, the backup, or the stored prompt files of either
    are not as reviewed), `prompt_missing`, `prompt_refused`,
    `draft_refused`, `unknown_profile`, `profile_not_editable`,
    `store_unavailable`, `source_refused`, `backup_unavailable`, `attestation_invalid` and
    `internal_error`. `store_change_unrecorded` means the new source may be on
    disk, but recording it did not finish. Every governed call is denied while
    the store shows as failed, and the message says what to do then. After a
    failed manifest, another import or restore recovers the store; but a
    restore that got that far has made the source it replaced the backup, so
    restoring again would reinstall that one. When only the recovery could not
    be recorded, the audit log takes no more records and the daemon must be
    restarted.
  - While the state root, `store/` or `state/` is not private, or a directory
    is in the manifest's place, a review and every commit are refused as
    `internal_error`, naming the path, before anything is written. Guard does
    not move it: that is done by hand.
  - After a commit, a decision made before it is stale: `call.begin` and
    `exec.redeem` refuse it. A root session selects its profile again on its
    next call; a child whose pinned profile is gone is blocked until the store
    defines it again. Pending ASKs stay queued, but an `allowOnce` ends in a
    deny and a `save` is refused as `stale_revision`.

- `ask.candidates { askId }`, `audit.list`, `audit.candidates`,
  `session.selectProfile` and `posture.approve` are added
  by the milestones that build them. Each that changes something takes an
  attestation, and each commit carries the expected store state.

## Exec spec (D32)

`ExecSpec` is the platform-neutral description of one sandboxed shell run.
The core produces it from policy, and `guard-sbpl` compiles it to SBPL:

```text
{
  "version": 1,
  "argv": ["/bin/zsh", "-c", "npm test"],
  "cwd": "/abs/path/src",
  "sessionRoot": "/abs/path",
  "home": "/Users/someone",
  "logTag": "CMD64_cGktZ3VhcmQtcnVuLTE=_END_",
  "env": { "TMPDIR": "/private/tmp/pi-guard-XXXXXX", "SANDBOX_RUNTIME": "1" },
  "filesystem": {
    "readAllowRoots": [], "readDenyRoots": [],
    "writeAllowRoots": [], "writeDenyRoots": []
  },
  "network": { "mode": "deny", "allowLocalBinding": false },
  "allowAppleEvents": false,
  "allowMachLookup": []
}
```

Every path, `argv[0]` included, is absolute and normalized; roots and Mach
services are unique, and no argument or service holds a NUL byte. No string
may hold an unpaired surrogate (`spec_malformed`); the emitted patterns rely
on ECMA-262 `u`-mode semantics for `\uD800-\uDFFF` and may not compile in
non-JS validators (Rust `regex`, PCRE).
`env.JAVA_TOOL_OPTIONS` is present exactly when network is denied with local
binding, so the schema is a union keyed on `network`. The TypeBox
schema (`execSpecSchema`, emitted as `schemas/protocol/exec-spec.json`) and
`guard-sbpl`'s Rust parser accept exactly the same specs:
`execSpecParity.test.ts` gives both every valid and invalid protocol sample.

The generated profile must match what
sandbox-runtime 0.0.71 generates for the same policy through today's
`toRuntimeConfig`, including its default write paths, with two changes:
`enableWeakerNetworkIsolation` is derived (true exactly when the network mode
is `allow`), as it is today; and a `*` anywhere in a Mach service is refused
(`spec_mach_service_wildcard`), where sandbox-runtime 0.0.71 emits
`global-name-prefix` for a trailing `*`. The second is a deliberate
divergence, safe because `runtimeRequirements.ts` declares only exact names.
`enableWeakerNetworkIsolation` is not a field of the core's `SandboxSpec`;
`sandbox.lib`'s `toRuntimeConfig` derives it from `network`, and the oracle
pins that derivation.

`sessionRoot` anchors sandbox-runtime's mandatory denies (its dangerous files
and directories, `.git/hooks` and `.git/config`) whatever the command's `cwd`.
sandbox-runtime anchors them at Pi's process cwd, which is the session root,
so a command run from a subdirectory keeps today's protection. `guard-exec`
resolves the root with `realpath(3)`, as `getcwd(3)` reports Pi's cwd, and
fails with `session_root_unavailable` if it cannot.

`home` is the session user's home, which the daemon supplies
(`RuntimeInputs.home`). sandbox-runtime joins its default write paths
(`~/.npm/_logs`, `~/.claude/debug`) onto `os.homedir()`; `guard-exec` joins
them onto `home` and never reads its own `HOME` or the password database.

`logTag` is unique to the run. The profile writes it where sandbox-runtime
writes its own tag (the `; LogTag:` line and every `(with message ...)`), so
the daemon's single `log stream` can attribute each kernel denial to its run,
as `main` does since `d3014a8`. The daemon mints it in sandbox-runtime's form,
`CMD64_<base64 of a pi-guard- run id>_END_...`, so one predicate on the
encoded prefix selects Guard's runs. It is 1 to 256 characters of base64,
`_` and `-`, since it is written into an SBPL string unescaped.

`guard-exec` inherits its parent's environment and sets the spec's `env`
overlay over it, adding nothing else. The core computes the overlay
(`execEnvironment`) as sandbox-runtime's wrapper sets it today, without the
proxy variables. It is a closed object:

- `TMPDIR`: the session's Guard scratch directory (today's
  `CLAUDE_CODE_TMPDIR`), an absolute normalized path.
- `SANDBOX_RUNTIME`: always `"1"`.
- `JAVA_TOOL_OPTIONS`: present exactly when the network is denied with local
  binding. The core is handed the session's inherited `JAVA_TOOL_OPTIONS` as
  data and appends `-Djava.net.preferIPv4Stack=true` exactly as
  sandbox-runtime 0.0.71 does: `"<inherited> -Djava.net.preferIPv4Stack=true"`,
  just the flag when nothing (or an empty string) is inherited, and the
  inherited value unchanged when it already contains the flag. Both schemas
  require a NUL-free value that contains the flag (Rust reports
  `spec_java_tool_options_without_flag`). They require "contains", not
  "ends with", because sandbox-runtime keeps an inherited value that holds
  the flag anywhere, so the flag is not always last.

The oracle test compares the overlay with the variables sandbox-runtime's
wrapper sets for the same spec.

## Layout (D26)

```text
~/Library/Application Support/PiGuard/        0700, all of it a Guard path
  daemon.json                                 version, mode, stateRoot, home, guardExecPath, approvers, limits
  versions/<rev>/                             copied build: daemon.mjs, node, guard-exec, addon, manifest.json
  current -> versions/<rev>
  run/request.sock, run/admin.sock
  store/profiles.jsonc, store/profiles.jsonc.bak, store/prompts/
  state/                                      versioned authority state files
  audit/                                      bounded, redacted JSONL segments
~/Library/LaunchAgents/<label>.plist          daemon; a second plist for the UI
```

Dev and test daemons (D17, D33) use the same layout under a temporary
directory, honor `PI_GUARD_PROFILE_CONFIG`, and report `mode: "dev"`.

The layout is fixed, so `daemon.json` does not list socket, run, store, state
or audit paths: `modules/guardLayout.ts` derives them from `stateRoot` for the
daemon and the Pi adapter alike. `daemon.json` holds `version` (1), `mode`
(`cooperative` or `dev`), `stateRoot` (absolute), `home` (absolute; the home
directory sessions are resolved against, which Phase 6 replaces with a per-uid
lookup), `guardExecPath` (absolute; the `guard-exec` the self-check runs),
`approvers` (a list of `{ executablePath }`, absolute), and optional
`limits` that override the defaults in `daemon/limits.ts`:

| Limit                      | Default       | Minimum |
| -------------------------- | ------------- | ------- |
| `requestConnections`       | 128           | 1       |
| `approverConnections`      | 4             | 1       |
| `handshakeTimeoutMs`       | 5000          | 1       |
| `unsentOutputBytes`        | the frame cap | 1       |
| `auditSegmentBytes`        | 1 MiB         | 1024    |
| `auditSegments`            | 32            | 1       |
| `stateFileBytes`           | 64 KiB        | 1       |
| `storeSourceBytes`         | 1 MiB         | 1       |
| `pendingAsksPerSession`    | 16            | 1       |
| `pendingAsksPerLineage`    | 32            | 1       |
| `pendingAsksTotal`         | 64            | 1       |
| `execTicketTtlMs`          | 30000         | 1       |
| `sandboxCheckTimeoutMs`    | 15000         | 1       |
| `sandboxRecheckIntervalMs` | 60000         | 1       |

`handshakeTimeoutMs`, `sandboxCheckTimeoutMs` and `sandboxRecheckIntervalMs`
are at most 2147483647: Node runs a timer with a longer delay at once.

`guardExecPath` is required and has no default, environment override or PATH
search: a missing or relative one fails the start by name. The installer
(M8, packaging) writes the copy in the daemon's own `versions/<rev>/`. A dev
daemon names the package's build, `native/dist/guard-exec`.

The pending ASK caps must not decrease from `pendingAsksPerSession` to
`pendingAsksPerLineage` to `pendingAsksTotal`; a daemon whose caps do fails to
start. A session's lineage is the root it descends from: a session with no
parent is its own root, and a child takes its parent's root. The root is
recorded when the session registers, never re-walked, so a session stays in its
lineage after the sessions between it and the root end, and an ASK counts
towards the lineage its session was in when it opened until it resolves. Each
count cap also sets a byte share of an approver's snapshot, in the ratio of the
cap to `pendingAsksTotal`, and an ASK past either a count or a share is refused
`too_many_pending`. Residuals: the lineage cap stops one tree of sessions from
filling the daemon, but several unrelated trees together can still reach
`pendingAsksTotal`; and a session registered after every ancestor's session
has ended has no parent, so it starts a new lineage with a fresh allowance.

Unknown keys are refused. On start the daemon checks the state root, creates
`run/`, `store/`, `store/prompts/`, `state/` and `audit/` with mode 0700 when
they are missing, and verifies each existing one (a real directory owned by its
uid, mode 0700). It never repairs one: a wrong mode or owner is a `fatal` line
and exit 1.

## State files (D21, D22, D31)

The daemon's authority state lives in versioned files under `state/`, and the
store's source under `store/`. `daemon/durableFiles.ts` writes them and
`daemon/stateFiles.ts` reads and writes the versioned ones.

- **Durable write.** The content goes to an exclusive (`O_EXCL`,
  `O_NOFOLLOW`) temporary file in the same directory, mode 0600, is flushed
  (`fsync`), renamed over the target, and the directory is flushed. A crash
  leaves the old file or the new one. A failed write leaves the target
  untouched and surfaces the filesystem error. Node's `fsync` on macOS does
  not flush the drive cache (`F_FULLFSYNC`), so durability against power loss
  is best effort.
- **Format.** `{ "version": N, "data": … }`, validated against the file's
  schema on read and on write. A file whose version is newer than the build's
  fails with `future_version`; an older one, which has no migration yet, with
  `unknown_version`. Neither is guessed at or defaulted (D22).
- **Reads fail closed.** The directory must be private (0700, owned by the
  daemon's uid, not a symlink) and the file a regular file, opened with
  `O_NOFOLLOW`, owned by the daemon's uid, mode 0600, and no larger than the
  caller's `maxBytes`. An unsafe directory is an `UnsafeDirectoryError`. Each
  violation by the file is a `StateFileError` with its own `problem`
  (`symlink`, `not_regular_file`, `wrong_owner`, `wrong_mode`, `access` when
  the open was refused, `oversize`, `malformed`, `invalid_data`, `future_version`,
  `unknown_version`). A missing file is `{ found: false }`, which callers
  must treat as "first run" only where that is meaningful.
- **Private directories.** `ensurePrivateDirectory` creates a missing directory
  with mode 0700 and verifies an existing one; it never repairs one.

## Audit (D21, D31)

`audit/` holds JSONL segments `audit-<firstSeq>.jsonl` (mode 0600), written by
`daemon/auditLog.ts`. Each line is one record:
`{ v: 1, seq, time, epoch, kind, …fields }`. The typed, closed union lives in
`daemon/auditRecords.ts`; M7 adds the call and decision kinds. M5's kinds are
`daemon.started`, `daemon.stopped`, `session.registered`, `session.ended`,
`store.committed`, `store.imported`, `store.restored`, `store.change_undone`,
`store.failed`, `store.recovered`, and the log's own `audit.truncated`, `audit.recovered`,
`audit.closed` and `audit.unclean_end`. M7's last slice adds
`sandbox.check_passed { guardExecPath }`,
`sandbox.check_failed { guardExecPath, code, failedChecks, detail }` and
`call.finished { sessionId, callId, exitCode, denials }`, where `denials` is
how many there were (at least; `null` when unavailable), never their text. A
session that ends before its `call.finish` is answered has no such record.
Version 1 is frozen at M7 with no
bump: dev logs written before M7 lack `posture` on `session.registered`, and
the reader reports those records as problems.

- **When they are written.** The daemon opens the log at startup and
  writes `daemon.started`; `daemon.stopped` follows the end of every
  connection (and so every `session.ended`) on shutdown.
  `session.registered` is written before the session exists: a record that
  cannot be written fails `session.register` with `internal_error` and
  creates no session. It carries the session's profile and its
  posture (`null` for none). `session.ended` is written after the session ends, and
  a failure there is logged as `audit_failed` rather than thrown. The store
  records its own transitions: `store.committed`, `store.imported` and
  `store.restored` with the new revision, written ahead of the files: the
  record states an intent, and a failed audit write applies nothing. If the
  files then fail before the new source is on disk, the change is undone and
  `store.change_undone { revision, complete }` follows, with the revision that
  was not installed; `complete` is false when a step of the undoing failed
  too. That record failing is logged as `audit_failed`. If the source may be
  on disk, the store's state reports what happened.
  `store.failed` once when a failure is first seen, and `store.recovered` when a failed store is
  usable again, whether an import or an outside fix did it.
  `store.imported` and `store.restored` also carry the `attestation` kind and
  `replacedRevision`, `null` when there was no source or it could not be read.
  They carry `prompts` too (see Prompt files below). Both writers set all
  three; they are optional to the reader, so a version 1 log written before
  they existed still parses. The `store.committed` of a created or edited
  profile carries the same and `profile`, its new name; never the draft. That
  of a rule save has the revision only: its `ask.resolved` has the
  attestation.

- **What a call record names.** `call.decided` carries the `operationKind`,
  a shell call's full `command` (else `null`), and a `target`: what a
  non-shell operation acted on, a `path` or `search` operation's path or a
  `networkFetch`'s URL, else `null` (a shell call, custom tool, child launch
  or component load). It never carries file contents, edit text, a search's
  pattern or a custom tool's input; the operation the adapter sends has
  none of them except a custom tool's input, which is not recorded. Every
  writer sets `target` (allow, deny, an approver's answer, and the deny of
  a call whose deciding failed); a cancelled call writes `call.cancelled`,
  which has no target. Version 1 keeps reading a `call.decided` written
  before `target` existed: the field is optional to the reader, so such a
  record parses with no `target`. `target` is free text, redacted and
  bounded like `command`; an operation has at most one of the two, so the
  record's largest size is unchanged.
- **Bounds.** A segment holds at most `segmentBytes` (at least 1024) and the
  log keeps at most `segmentCount` segments; a record that cannot fit a
  segment is refused (`record_too_large`). The daemon takes both from its
  limits. A failed write or roll fails the log: every later append throws.
  A refused or failed append consumes its seq in memory, but a failed write
  stops the log, so nothing after it reaches the disk in that run and the
  seq never shows as a gap by itself. A lost record is made visible at the
  next start by `audit.unclean_end` (see Recovery). The gap marks where the
  loss happened, not how many records were lost.
- **Redaction** runs on every string at `append`, the single write path:
  `NAME=value` where NAME contains `TOKEN`, `SECRET`, `PASSWORD`, `PASSWD`,
  `KEY` or `CREDENTIAL` (case-insensitive), `Bearer <token>`, and URL
  userinfo become `[redacted]`, as does a URL query's secret-named
  parameter (`?token=x`, `&api_key=x`, by the `NAME=value` shape). A
  private-key flag's value stays when it is evidently a path (it starts
  with `/`, `~`, `./` or `../`: `--private-key ~/.ssh/id`), so the audit
  shows which key file was used; any other value is scrubbed, and
  `PRIVATE_KEY=` assignments and JSON or YAML keys are scrubbed whatever
  their value. A string longer than 4096 characters is cut
  with a `…[truncated N]` marker (N counted from the original length; only
  the first 8192 characters are scrubbed). It is best effort and matches shapes, not
  meaning, so free-text fields must stay few.
- **Durability.** Appends are synchronous and flushed when a segment rolls and
  when the log closes, not per record, so a crash can lose the last few
  records. A failed write or roll surfaces to the caller, which fails the
  operation, and changes no state: no seq is consumed.
- **Retention names its loss.** Dropping the oldest segments writes
  `audit.truncated { droppedThroughSeq }` at the head of the new segment.
- **Recovery.** `seq` continues across restarts. A healthy `close` writes
  `audit.closed` as the log's last record and flushes. On open, a non-empty
  log whose newest valid record is not `audit.closed` did not end cleanly (a
  crash, or a write that failed): the log skips one seq and starts a new
  segment whose first record is `audit.unclean_end { previousEpoch }`, the
  epoch of the newest valid record (`null` if the newest segment holds none).
  A newest segment that ends mid-record is an unclean end already: its new
  segment leads with `audit.recovered { tornSegmentFirstSeq, discardedBytes }`
  alone, with one seq skipped. A failed log writes no `audit.closed`, so the
  failure is reported at the next start, with one exception: a run that
  reopens a cleanly closed segment and whose first append fails with zero
  bytes written leaves the old `audit.closed` as the newest record, so the
  next open reads the log as clean. The daemon still fails loudly there,
  because `daemon.started` is the first append and `startDaemon` rejects when
  it fails. A crash that lost nothing still shows the marker, because a crash
  cannot rule out loss.
  The markers expose crashes and failed writes, not tampering by a same-uid
  process; that waits for the service uid (D1; plan, M5 residuals).
- **Reading.** `readAuditLog` returns the valid records and a list of
  problems: `seq_gap` (including a start after seq 1 once retention has
  dropped records), `corrupt_line`, and `torn_final_line`. A log with any
  problem is not presented as complete.

## Store (M5)

The daemon reuses the core's profile commit code rather than a parallel copy.
Each of the three commit paths (`applyProfileAuthoringCommit`,
`applyProfileRuleChanges`, `appendCustomToolRules`) takes an optional
`writer: ProfileSourceWriter`. A writer runs one mutation with exclusive access
to the source and hands it `write({ source, expectedRevision })` and
`assertExclusive()`. The default is the lockfile writer Pi uses today, so Pi is
unchanged until M8; the daemon passes a durable single-writer implementation.

The daemon does not commit drafts through `applyProfileAuthoringCommit`. It
calls `validateProfileAuthoringCommit` at review, which writes nothing, and
installs the source that returns as it installs an import. Two of its steps
are injected, with Pi's behaviour as the default: `readSource`, for which the
daemon gives the source it verified, and `promptFiles`, which in Pi checks the
file at the declared path and in the daemon opens nothing. Creating a missing
prompt file is not one of them: only `applyProfileAuthoringCommit` does it.

Every list a draft or a rule save changes is edited entry by entry, so an
unchanged entry keeps its text and no comment in the list is lost. A comment
beside an added entry may end up next to it: one after the last entry on its
line follows the appended entry. A draft's lists are all edited from one parse
of the source; a rule save parses it again for each custom tool. A sandbox is edited by member, but written whole when the stored one is not an
object or the draft's is empty.

`modules/core.lib` exports what the daemon needs to use the store without
widening `daemon-allowed-imports`: `ProfileSourceWriter`,
`ProfileConfigConflictError` and `profileSourceRevision({ source })` (the
former private `sourceRevision`; an absent source hashes like an empty one).
The `sourceRevision` field on snapshots and prepared commits keeps its name.
A mutation of a profile file that does not exist yet edits a template
(`{ "profiles": {} }`), but its revision is the absent source's, so the
revision a snapshot of the absent file reports is the one a first commit is
checked against.
`loadProfileConfigSnapshot`, `ProfileConfigLoadError` and the `RuntimeInputs`
type arrived with the store, which validates an import with them. The others
the daemon will need (`ProfileConfigVersionError`, `matchDirectoryGlobs`, and
the types `ProfileConfigSnapshot`, `DirectoryGlobDeclaration` and
`ProfileSourceAccess`) are added with their first consumer, because knip
rejects an export nothing uses.

### The daemon's store (`daemon/guardStore.ts`)

`openGuardStore({ stateRoot, limits, reporting })` serves and commits
`store/profiles.jsonc`. The state root and its store and state directories must
already exist and be private (the daemon creates them on start), and are
checked again on every use. Nothing is read until the store is used.

- **Manifest.** `state/store.json` (a versioned state file, `{ revision }`)
  records the revision the daemon last committed or imported. The daemon is the
  only writer of the source, and the manifest is what tells an edit it did not
  make from one it did.
- **State.** `state()` re-reads the source and compares it with the manifest on
  every call, and nothing about a failure is kept in memory, so a running
  daemon and a restarted one agree. It is `{ status: "usable", revision }` or
  `{ status: "failed", code }`, the protocol's `StoreStatus`. The daemon
  passes `reporting`: its audit log, and `onStateChange`, told of each change
  after the first state seen, which goes out as `store.changed`. A store
  opened by anything else has neither.

  | Manifest                                                                                                                                     | Source                                                                                                                                                  | Result                                                   |
  | -------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------- |
  | none                                                                                                                                         | none                                                                                                                                                    | usable, first run: no source, the shipped profiles serve |
  | none                                                                                                                                         | present (even empty)                                                                                                                                    | failed `source_unmanaged`: an import goes through the UI |
  | present                                                                                                                                      | none                                                                                                                                                    | failed `source_missing`                                  |
  | present                                                                                                                                      | other revision                                                                                                                                          | failed `source_changed`                                  |
  | present                                                                                                                                      | its revision                                                                                                                                            | usable                                                   |
  | not a private regular file, malformed, an older version, or in a directory that is missing or not private, or under a state root that is not | any                                                                                                                                                     | failed `manifest_invalid`                                |
  | a newer version (D22)                                                                                                                        | any                                                                                                                                                     | failed `manifest_future_version`                         |
  | any                                                                                                                                          | a symlink, not a regular file, wrong owner or mode, no permission to read it, over `storeSourceBytes`, or in a directory that is missing or not private | failed `source_unreadable`                               |

  The manifest is checked first, so its failure is the one reported when both
  files are bad. An absent source and an empty one share a revision, so only the manifest
  tells them apart: with a manifest, a missing source fails and an empty one
  does not. Putting an edited source back byte for byte matches the manifest
  again and clears the failure.

- **Serving.** `verifiedSource()` returns `{ source, revision }` (`source` is
  `undefined` on first run) or throws `GuardStoreFailedError` with the code and
  detail. The session engine builds each session's snapshot from it, so there
  is no read race. A failed store serves nothing and refuses commits: the
  adapter denies every governed tool (D33).
- **Commits.** `commit({ apply })` calls `apply({ configPath, writer })`, where
  `apply` runs one of the three core commit functions. The writer refuses any
  other path (`GuardStorePathError`) and a failed store. `write` verifies the
  source again, rejects a stale `expectedRevision` with
  `ProfileConfigConflictError`, refuses a source over `storeSourceBytes`, and
  then makes the change in the order under "Write order" below. A crash or a failed
  manifest write after the rename leaves a source the manifest does not
  vouch for: a failed store (`source_changed`, or `source_unmanaged` on a
  first commit), never one adopted silently. The commits are
  synchronous, so the daemon's one thread serializes them without a lock.
- **Prompt files** (`daemon/promptStore.ts`). Each reviewed text is
  `store/prompts/<sha256>.md`, mode 0600, never modified.
  `state/prompts.json`, a versioned state file whose `sources` is a list of
  `{ sourceRevision, prompts: [{ declaredPath, revision }] }`, maps the
  current source's and the backup's revisions to their declared paths and the
  hash of each text. The manifest does not change, and the source keeps its
  declared paths byte for byte.
  - `readPrompt({ profile, declaredPath, sourceRevision })` reads the copy
    with the private-file reader and checks its hash on every use. A copy
    that is missing, changed, a symlink, not a regular file, not private, or
    that a system error keeps from being read, disables that prompt file only: the store stays usable.
  - A store with no `prompts.json` opens normally, and every prompt file its
    source declares counts as missing. So does one whose `prompts.json` is
    malformed or unsafe. An import repairs either: it sets an unusable index
    aside (`prompts.json.unsafe-<time>-<id>`) and writes a new one.
  - A system error reading the index is not taken as "none stored". Sessions
    lose their prompt files while it lasts, and a review or a commit fails
    with nothing written. The failed review ends the approver's connection, as
    any system error reading the store does; a failed commit answers
    `internal_error`.
  - A missing `store/prompts/` is created. One that is not private is never
    repaired, and its copies count as unusable. A review then still succeeds.
    An import that carries prompt files is refused as `internal_error` before
    anything is recorded. Restores, rule saves and imports without prompt
    files succeed, and their cleanup fails and is logged.
  - An import installs the text it carries, and a draft the texts its review
    held. A rule save attaches the current
    source's prompt files to the new revision (with an unusable index it
    leaves the index alone). A restore uses those the backup already has.
  - Copies and index entries that neither the source nor the backup refers to
    are removed only after a complete change, and none are if either file or
    the index could not be read. A failed cleanup is logged and undoes
    nothing.
  - `store.imported`, `store.restored` and a draft's `store.committed` audit
    records carry `prompts: [{ declaredPath, revision }]`, never text.
- **Write order.** Rule saves, drafts, imports and restores share it:
  1. The new source, backup, manifest, prompt copies and prompt index are
     written and flushed beside their targets, so a full disk changes and
     records nothing.
  2. The audit record is appended; a failure applies nothing.
  3. The prompt copies are renamed into place, then the index, which lists
     the new source's prompt files and still lists the old source's and
     backup's, so whichever source a failure or a crash leaves has its own.
     One exception: the entry for the revision being installed lists this
     change's prompt files. If that revision is already the source or the
     backup, a crash or a failed undo can leave it with the new reviewed
     text; the old mapping is then only in the `.kept-` index below.
     The old index keeps a second name (`prompts.json.kept-<time>-<id>`)
     until the change is done.
  4. The previous source becomes `store/profiles.jsonc.bak` (not when there is
     none, or when it is the same as the new one). The old backup keeps a
     second name, `profiles.jsonc.bak.kept-<time>-<id>`, until the change is
     done. A crash can leave that file behind, and it may be the only copy.
     Anything but a file at the backup's path, such as a directory, is renamed
     aside to `profiles.jsonc.bak.unsafe-<time>-<id>`.
  5. A source that cannot be read is renamed aside. If there is no manifest,
     the new one is put in place first, so the store cannot read as a first run.
  6. The new source is renamed into place, then the manifest.

  A failure after step 2 and before step 6's first rename puts the prompt
  index, backup and source back and records `store.change_undone`; if the source had been set
  aside it is a `GuardStoreSourceMovedError`. One after that rename is a
  `ProfileSourceReplacedError`.

- **Recovery.**
  `replaceFromImport({ source, prompts, runtimeInputs, reviewed, attestation })`
  and `restoreBackup` (which takes `expectedBackupRevision` and
  `expectedBackupPrompts` in place of `source` and `prompts`)
  replace the source from any state, including a failed one.
  `replaceFromDraft` takes an import's input with the reviewed `missing` paths
  and the `profile`, and only replaces a usable one. `reviewed` is what
  `reviewed()` returned: the state, the source to be replaced and its stored
  prompt files (`GuardStoreStateChangedError` if any of them, or the backup or
  its prompt files, differs). A
  readable source is pinned by its content. An unreadable one is pinned by its
  file identity (inode, owner, mode, size and times) and, for a symlink, its
  target's name; what the target holds is neither read nor pinned. Source text
  that is not well-formed Unicode is refused
  (`GuardStoreSourceNotWellFormedError`), since what is stored would differ
  from what was checked. The new source
  must load as a profile file for `runtimeInputs`, so a malformed one, or one
  from a newer Guard (D22), is refused with `ProfileConfigLoadError` and the
  store is untouched. So is it while the state root, `store/` or `state/` is not private
  (`UnsafeDirectoryError`): Guard never repairs a directory, so that is done
  by hand before any recovery. A readable source becomes the backup, so an external edit
  is kept, not lost, and a second restore undoes the first. A source that
  cannot be read safely (a symlink, a FIFO, over the size cap, not private) is
  renamed aside unread to `profiles.jsonc.unsafe-<time>-<id>`, so a bad file
  never prevents recovery; the backup is then left as it is, and so is a stale
  backup when no source exists, because it may be the only copy. If the
  manifest cannot be put in place after the source was replaced, the commit throws
  `ProfileSourceReplacedError`, the store is failed (`source_changed`), and the
  prompt copies and index the change wrote are kept because the source
  references them.
  Its subclass `GuardStoreRecoveryUnrecordedError` is thrown when the recovery
  itself cannot be audited: the source and manifest are then complete, and a restarted daemon finds the
  store usable. Approvers reach these through `store.import`,
  `store.restore` and `profile.commit`.
- **What does not load.** Two rules of the shared loader, so they hold for Pi
  too. A profile file that repeats a key in any object, at any depth, is
  refused as malformed (`ProfileConfigMalformedError`, naming the key's path):
  readers of a repeated key can disagree on which one counts. And resolving a
  file is bounded, before each copy is made, by `profileResolutionLimits`
  (`modules/profileResolutionLimits.ts`): 8,000 entries and 500 protected
  rules in one profile, 100,000 entries in all, and 500,000 copied while
  merging. An entry is a rule, tool name, annotated argument or sandbox path,
  counted again for each 1,000 characters; a `description`, `emoji` or
  `promptFile` counts the same way, but only when longer than that. The same
  limits hold a file's directory globs to 2,000 characters together, checked
  before any is matched.
- **Limits.** The store reads `stateFileBytes` and `storeSourceBytes` from the
  daemon's limits.
- **Not covered.** Two daemons on one store are excluded by the live-socket
  refusal, not by the store. Any same-uid process can edit the source and the
  manifest together while the daemon is down, so this detects accidents, not a
  determined agent. Durability against power loss is best effort (see State
  files). The same process can also edit a prompt copy and its index entry
  together, which the hash check does not detect.
