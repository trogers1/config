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

| Source  | When                               | Outcome values                     |
| ------- | ---------------------------------- | ---------------------------------- |
| posture | `deny` or `allow` resolved the ASK | `deny`, `allow`                    |
| user    | the user answered the prompt       | `deny`, `allow-once`, `saved-rule` |
| no-ui   | no UI, so the ASK was denied       | `deny`                             |

Stale answers and failed refreshes are not decisions and are not recorded.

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
  with the same private-path checks as `workerProfileAuthority.ts`, failing
  loudly if ownership or mode is wrong.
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
  parentSessionId: string | null, // subagent launcher's session, when a child
  cwd: string,
  startupCwd: string,       // anchor for relative path rules
  repoRoot: string | null,  // git toplevel of cwd, when inside a repository
  profile: ProfileName,
  posture: "deny" | "allow" | null,
  source: "posture" | "user" | "no-ui",
  outcome: "deny" | "allow" | "allow-once" | "saved-rule",
  kind: "bash" | "read" | "write" | "custom",   // PermissionRequestKind
  toolName: string,
  request: string,          // capped at 2 KiB; made terminal-safe when shown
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

- Add the directory to `defaultProtectedPathRules` (deny, read and write), and
  verify the Bash sandbox denies it too.
- No redaction (decided): requests are stored as-is so suggestions keep full
  fidelity. Protection is the 0700/0600 modes plus the protected-path default.
  The README states that the log can contain secrets that appeared in commands.
- The audit view shows where each suggestion came from (session, cwd, time) so
  a planted entry has to survive the user reading it.

## `/posture-audit`

`/posture-audit [days]` (default 14):

1. Read records, report unreadable lines and truncation markers first.
2. Group by `(profile, kind, draft identity)`. Records with no draft are listed
   in a separate "cannot become rules" section with their reasons.
3. Open the shared fuzzy picker (`ProfilePicker`) over the groups, ordered by
   count. Each row shows the draft pattern, counts per outcome, number of
   sessions, last seen, and a signal label:
   - **reviewed**: the user chose `allow-once` or `deny` at a prompt (strongest
     evidence);
   - **unreviewed**: only posture resolutions;
   - **conflicting**: both allow and deny outcomes.
4. Choosing a group offers:
   - **Save allow rule…**: opens the existing rule editor (`rememberRule`) with
     the group's draft;
   - **Save deny rule with guidance…**: same editor, decision `deny`, so future
     posture denials carry the guidance to the agent;
   - **Dismiss**: stored in `dismissed.json` in the same directory, keyed by
     group identity, and hidden from later audits;
   - **Show examples**: recent requests, sessions and cwds.
5. Saving is offered only when the group's profile is the active, user-owned
   profile. Other groups say which profile to switch to.

Dismissals and saves are themselves recorded, so the audit can show what was
already handled.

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
- The log directory and files are 0700/0600; wrong ownership or mode fails
  loudly.
- `read`, `grep`, and Bash access to the log directory are denied by default.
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
