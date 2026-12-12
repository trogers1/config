# Posture audit: learn profile rules from resolved ASKs

## Goal

A posture (`deny` or `allow`) resolves every ASK left after profile composition
without a prompt. Each of those resolutions is evidence about a rule the profile
is missing. Record them, and let the user turn repeated ones into profile rules
with `/posture-audit`, so the posture is needed less over time.

Nothing is applied automatically. Every rule goes through the existing rule
editor and is saved only after the user reviews it.

## Relation to the guard-server plan

[`harness-agnostic-guard-server.md`](harness-agnostic-guard-server.md) already
calls for audit as "bounded, redacted, append-only JSONL with schema version and
rotation" with "create rules from this decision" in the trusted UI (D21, Phase 1
storage item 5). This plan is the first slice of that, in the current in-process
extension:

- Same storage shape (versioned JSONL, size and age bounds, explicit truncation
  markers), so the daemon can take the records over later.
- Same rule path: records hold the serializable rule draft the ASK prompt already
  builds, and turning a record into a rule reuses the prompt's save flow.
- Same limitation as today's cooperative milestone: the log is written by a
  process running as the user. Protection is the protected-path default below,
  not OS ownership. The guarded milestone moves it under the service UID.

## Recording

### Where

One hook in `confirmOrBlock` (`extensions/guard.ts`), the only path to a
permission prompt. It records after the outcome is known:

| Source  | When                               | Outcome values                                    |
| ------- | ---------------------------------- | ------------------------------------------------- |
| posture | `deny` or `allow` resolved the ASK | `deny`, `allow`                                   |
| user    | the user answered the prompt       | `deny`, `allow-once`, `saved-allow`, `saved-deny` |
| no-ui   | no UI, so the ASK was denied       | `deny`                                            |

A save is `saved-deny` when any saved rule denies. `deny` and `saved-deny`
count as denied in the audit. Stale answers and failed refreshes are not
decisions and are not recorded.

`confirmOrBlock` gets a required `audit` argument from every caller, so none can
forget it. It carries a display form of the request, the ASK rules' guidance, and the
suggestion: the rule rows the ASK editor would open with (`AskRuleCandidate[]`,
now a TypeBox schema in `policyHelpers.ts`), the custom tool's input (up to
16 KiB), or `none` with a reason when the request cannot become a rule (parse
errors, unresolved dynamic paths, a path ASK reached through a custom tool).
Whether the profile is user-owned is checked when the audit saves, not when
recording.

### Storage

- Directory `~/.pi/agent/pi-guard-decisions/`, mode 0700; files 0600. Checked
  with the private-path checks shared with `workerProfileAuthority.ts`
  (`privateState.ts`); files are read and appended through one descriptor
  opened without following symlinks and checked with `fstat`, including a
  single hard link. Logging fails open: a failed check skips the write (never
  writing to an unsafe location), keeps the decision, and warns once per
  distinct problem. `/posture-audit` refuses an unsafe log.
- `PI_GUARD_DECISION_LOG_DIR` relocates the log for tests only. The subagent
  launcher removes it from children, which would otherwise inherit it from the
  tmux server environment.
- One file per session per day: `<YYYY-MM-DD>-<sessionId>.jsonl`. Subagent
  children have their own session ids, so no two processes write one file and no
  lock is needed.
- Bounds: a file stops at 1 MiB, ending with a `truncated` marker record. Files
  older than 30 days are deleted at session start.
- Records are validated with a TypeBox schema on write and read
  (`parseOrThrow`). `/posture-audit` reports unreadable lines with file and line
  number instead of skipping them silently.

### Record (schema v1)

```ts
{
  v: 1,
  id: string,               // uuid
  time: string,             // ISO 8601
  sessionId: string,
  sessionFile: string | null,  // null for in-memory sessions
  entryId: string | null,      // session leaf when the decision was made (the turn)
  toolCallId: string,
  parentSessionId: string | null, // subagent launcher's session id (validated), when a child
  cwd: string,
  startupCwd: string,       // anchor for relative path rules
  repoRoot: string | null,  // git toplevel of cwd, when inside a repository
  profile: ProfileName,
  posture: "deny" | "allow" | null,
  source: "posture" | "user" | "no-ui",
  outcome: "deny" | "allow" | "allow-once" | "saved-allow" | "saved-deny",
  kind: "bash" | "read" | "write" | "custom",   // PermissionRequestKind
  toolName: string,
  request: string,          // raw, capped at 2 KiB; made terminal-safe when shown
  suggestion:
    | { kind: "rules", candidates: AskRuleCandidate[] }
    | { kind: "custom", toolName: string, input: unknown }
    | { kind: "none", reason: string },
  askRuleGuidance: string[] // guidance of the ASK rules that matched
}
```

Types derive from the existing definitions (`askRuleCandidateSchema`,
`postureSchema`), not copies. A `{ v: 1, type: "truncated", time }` line marks
a file that reached the size cap.

### Protecting the log

The log holds raw commands and paths, and it feeds rule suggestions. An agent
that can read it can harvest secrets; one that can write it can plant entries to
coax the user into approving an allow rule.

- Add the directory to `defaultProtectedPathRules` (deny, read and write) by
  its literal home path and canonical form, so the kernel sandbox denies it to
  Bash subprocesses (the sandbox roots globs at the startup directory), plus a
  `**/.pi/agent/pi-guard-decisions` glob for the gate.
- No redaction (decided): requests are stored as-is so suggestions keep full
  fidelity. Protection is the 0700/0600 modes plus the protected-path default.
  The README states that the log can contain secrets that appeared in commands.
- The audit view shows where each suggestion came from (time, outcome, tool,
  profile, session and launching session, cwd and repository) so a planted
  entry has to survive the user reading it.
- Suggestions come from requests the agent chose, so the editor opens on deny
  unless the user approved every request in the group at a prompt.

## `/posture-audit`

`/posture-audit [days]` (default 14):

1. Read records, report unreadable lines and truncation markers first.
2. Group by `(profile, suggestion kind, suggested rules)`. Records with no
   suggestion are counted as "could not become rules". Each group is then
   re-checked against the current policy of its profile, as this session
   enforces it: rows that no longer ask are dropped, matched rules (and so the
   rule a save replaces) come only from that evaluation, and a group with no
   rows left is counted as already resolved instead of listed. Bash rows are
   re-checked as the segment commands they were recorded as, in the newest
   request's directory, and their pattern is that command, never a recorded
   pattern; path rows are re-checked against this session's startup
   directory.
3. Open the shared fuzzy picker (`ProfilePicker`) over the groups, ordered by
   count. Each row shows the draft pattern, counts per outcome, number of
   sessions, last seen, and a signal label:
   - **reviewed**: the user answered a prompt, and every answer agreed;
   - **unreviewed**: only posture or no-UI resolutions;
   - **conflicting**: both allowed and denied outcomes.
4. Choosing a group offers:
   - **save rule**: opens the existing ASK rule editor with the group's rows,
     where the user picks allow or deny per row and adds guidance. Rows open on
     allow only for a reviewed group with no denials, otherwise on deny;
   - **show requests**: the latest requests with their provenance;
   - **dismiss**: stored in `dismissed.json` in the same directory, keyed by
     group identity, and hidden from later audits.
5. Saving is offered only when the group's profile is the active, user-owned
   profile, checked again just before each save. Other groups say which
   profile to switch to.

Dismissals and saves are not recorded. A saved rule hides its group through
the re-check.

## Tests

Integration tests through `createExtensionHarness`, per `tests.md`:

- A posture `deny` and `allow` each write one record with the draft the prompt
  would have offered.
- `allow-once`, `deny`, and save choices at a real prompt are recorded; a stale
  answer is not.
- `/posture-audit` groups repeated requests, labels reviewed, unreviewed and
  conflicting groups, and saving from it adds a rule after which the same request
  is allowed without a prompt.
- Dismissed groups stay hidden.
- The log directory and files are 0700/0600; a wrong mode skips recording with
  one warning, keeps the decision, and makes the audit refuse the log.
- `read`, `write`, and Bash access to the log directory are denied by default,
  and the sandbox translation denies the literal home directory.
- Path, custom-tool, and no-UI records; saved allow and deny outcomes; the
  initial decision of reviewed and unreviewed groups; a group resolved by the
  current profile; a save that must not remove a rule changed since recording;
  the profile save blocker and request provenance.
- The launcher keeps `PI_GUARD_DECISION_LOG_DIR` out of children.
- A corrupt line is reported with its location; retention removes old files;
  the size cap writes a truncation marker.

## Out of scope

- Correlating a denial with what the agent did next.
- Applying anything without a review.
- Moving the log under daemon ownership (guard-server Phase 4/7).

## Decisions (Taylor, 2026-12-12)

1. Record every gate decision, not only posture resolutions.
2. No redaction; rely on file modes and the protected-path default.
3. Retention: 30 days, 1 MiB per session file.
