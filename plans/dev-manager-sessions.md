# Manager sessions for parallel dev work

## Goal

Let one agent session coordinate several dev sessions (for example, one ticket
or stacked MR per session), so that Taylor can switch the manager or any child
between Claude and Pi without losing state, and so that a fresh manager can take
over without reading an old transcript.

## Evidence

From the ADR-388/ADR-382 orchestration session (Claude, 2026-12-04):

- The new manager spent its first turns rebuilding state from the previous
  manager's ~14 MB transcript and untracked notes in another worktree.
- It started four children through the Claude app's `start_session`. Those
  children were app sessions, not dev sessions, so `dev switch`, `resume-all`,
  the activity markers and Pi could not see them.
- Messages from children to the manager worked well, including correct handling
  of a request to use secrets that only Taylor could approve. That came from the
  Claude app, not from this config.
- A child was blocked early by expired Auth0 CLI logins. A manager could check
  credentials before starting any children.

## Current baseline

- **dev registry** (`tmux_and_worktrees/bin/lib/dev_registry.py`): agent,
  `session_id`, `transcript_path` and worktree for each tracked pane. It never
  reads transcript contents. `dev learn` already starts an agent from another
  session's handoff metadata.
- **Activity markers** (`dev _working`, `dev _question`, set by Claude hooks and
  `home/.pi/agent/extensions/dev-session.ts`): working or waiting-on-question
  status for every dev session, on both agents. Status only, no messages.
- **pi-guard-subagents messaging**: the parent writes `<loadout>.message-*`
  files; the child checks for them about every 100 ms and delivers each with
  `sendUserMessage(..., { deliverAs: "steer" })`. Questions and completions are
  delivered once, with claim/ack (`extensions/interactive/recovery.ts`). This
  works only from Pi hosts, and only for children that parent launched.
- **Claude app messages between sessions**: Claude app only; not in this config.
- `plans/done/ticket-session-kickoff.md` listed cross-session messaging and
  another orchestration registry as non-goals. This plan reopens that scope on
  purpose.

## Principles

- **Children are dev sessions.** The dev registry plus the manager state file
  are the source of truth. Claude may also use its own messaging between
  sessions, but nothing depends on it.
- **A message is never an approval.** A message from one session can't approve
  anything for another. Requests that need Taylor go to Taylor.
- **The manager role is replaceable.** A new manager starts from the state file,
  the registry and live sources (Jira, git), never from an earlier transcript.
- **Both agents work the same way.** Every capability is a `dev` CLI command
  plus thin Claude hooks and Pi extension code. Neither agent's own features are
  required.

## Plan

### Phase 1: `dev manager` without messaging

Status: built, except `--manager NAME`, the launch-time summary and
`--preflight` (see below).

- `dev manager --session NAME [--session NAME ...]` makes the **current** dev
  session a manager. NAME is the dev session name shown in `dev switch`;
  `--session-id ID` is the escape hatch. Fail loudly on unknown or ambiguous
  names.
- `dev manager add --session NAME` and `dev manager remove --session NAME`
  change the managed set of the current manager; `remove --path` drops a
  closed child. `dev manager stop` ends the role and keeps the state file;
  `--manager-path` reaches a manager whose checkout is no longer registered.
  Not built: `--manager NAME` to change another running manager.
- Manager records (managed set and state file path, keyed by checkout path)
  live in `~/.local/state/dev/managers.json` beside the registry, not inside
  it, so the registry schema is unchanged. `resume-all` restores sessions by
  checkout path, which keeps membership intact.
- The `dev switch` picker marks managers (◆), groups their children (└) after
  them, and Ctrl+F folds managed sessions without a pending question.
- On request (`dev manager status`; not built: at launch), the manager gets a generated
  summary of each child: name, worktree, branch, agent and activity
  (working / question / idle). No transcript contents.
- The manager owns a state file covering stages, dependencies, which session has
  which ticket, steps waiting on Taylor, and open questions. It updates the file
  whenever it learns something.
  It lives under dev state (`~/.local/state/dev/managers/<name>/state.md`),
  because a manager spans worktrees and its notes shouldn't end up in an MR.
  The `manage-dev-sessions` skill tells the manager's agent how to use it.
- Not built yet: an optional `--preflight` step that runs checks named in the
  repo's config (for example `jira-ticket doctor`, Auth0 and AWS logins) and
  lists every login command Taylor needs to run before any child starts. For
  now the skill asks the manager to list them up front.

**Experiment:** run ADR-388/382 Stage 2 with a Phase 1 manager. Success means a
fresh manager can plan the next stage from the state file and `dev manager
status` alone, without opening an earlier transcript.

### Phase 2: `dev message`

Status: built, without a manager/child restriction: any dev session can
message any other. It differs from the plan below in three ways:

- The inbox is its own small Python implementation (`dev_message.py`), not
  shared with pi-guard-subagents, whose inbox lives in its TypeScript runtime.
- Pi delivers with `sendMessage` as a labelled custom message rather than
  `sendUserMessage`, so it is never presented as Taylor's prompt.
- The spike found a supported wake-up: a Claude `asyncRewake` hook on
  SessionStart and Stop waits for mail and exits 2, which wakes an idle
  session. No `send-keys` is used.

The `manage-dev-sessions` skill covers when a manager messages children.

- `dev message NAME "text"` writes a message file to the target session's inbox
  under dev state, using the same write-then-rename and claim/ack approach as
  pi-guard-subagents. If possible, take that logic out of pi-guard-subagents
  and share it rather than writing a second copy.
- Children report with `dev message manager "…"`, and the manager steers with
  `dev message <child> "…"`. Each message records its sender, and the recipient
  sees it labelled as coming from that session, not from Taylor.
- Delivery:
  - **Pi:** `dev-session.ts` checks the inbox and delivers with
    `sendUserMessage`, as the child runtime does.
  - **Claude:** a hook injects pending messages as context at the next
    `UserPromptSubmit` or `Stop`.
- **Spike first:** waking an idle Claude session. Find a supported way to
  start a turn for an inbox message without tmux `send-keys` into the pane. If
  there isn't one, choose between: (a) messages wait until the next prompt and
  the activity marker shows there's mail; (b) `send-keys`, limited to a fixed
  "check your inbox" prompt, never the message text.

### Phase 3 (optional): managers start children

- `dev manager new NAME --brief-file PATH`: create a child dev session in a new
  worktree with a kickoff brief, reusing `dev new` and the existing launch
  manifest, and add it to the managed set.

## Verification

- Phase 1: behavioral tests through `dev manager` with tmux fixtures, matching
  `tests/dev-learn.tmux.test.sh`: name resolution, add/remove, registry
  persistence, `resume-all` restoring the manager, status output, and loud
  failures for unknown or ambiguous sessions.
- Phase 2: inbox delivery tests for each agent's delivery path. Live tests
  with an agent need fresh authorization, as in pi-guard-subagents.
- Real-session check: the Stage 2 experiment above.

## Non-goals

- Reading child transcripts from the registry or from `dev` itself.
- Messages that grant permissions, answer approval prompts, or are presented as
  coming from Taylor.
- Automatic commits, pushes, MRs, merges, Jira writes or infrastructure
  commands by the manager.
- Depending on the Claude app or any single agent's session tools.
