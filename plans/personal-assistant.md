# Personal assistant: Claude Code behind a narrow tools server

## Status and intent

Draft plan (2026-12-09). Nothing is built. Claude Code behavior cited here comes
from code.claude.com documentation read on 2026-12-09, not from a probe; items
marked **Verify** must be checked against the installed version before a phase
that depends on them ships.

Run an always-available, mildly proactive assistant that triages email, drafts
replies for review, trashes junk with a report, and surfaces LinkedIn messages
with drafted replies. It runs on the user's own Claude subscription.

Control comes from what the agent _can call_, not from approval prompts: the
agent holds no account credentials and reaches the outside world only through a
tools server we write, whose verbs cannot send, forward, permanently delete, or
browse.

## Runtime decision

**The unmodified Claude Code CLI, signed in with the user's own subscription.**
Anthropic's policy (<https://code.claude.com/docs/en/legal-and-compliance>)
allows an individual to sign in to the unmodified Claude Code binary with their
own subscription, and its advertised limits "assume ordinary, individual usage".
It forbids third-party tools routing requests through consumer-plan credentials.

Rejected:

- **Hermes Agent with Claude OAuth.** A third-party tool routing subscription
  credentials, which the policy forbids; it also bills only Max extra-usage
  credits and does not work on Pro.
- **Hermes with an API key.** Viable, but the user chose the subscription.
- **A Hermes fork that runs Pi.** Keeps only Hermes's gateway and cron (a small
  fraction of a fast-moving Python project) at the cost of tracking upstream; the
  subscription question is unchanged.
- **Hermes pointed at a self-made endpoint that relays to `claude -p`.** The
  intermediation the policy forbids, one layer down.
- **Pi with `pi-claude` as the always-on runtime (for now).** It depends on
  Claude CLI internals that change between releases (for example the heartbeat
  format), so an unattended service would break on CLI updates; and it is a
  third-party harness driving the binary, a greyer reading of "ordinary use".
  Pi with pi-guard becomes the right host if the agent later gets a shell or
  browser (phase 7); the tools server is runtime-independent, so the swap is cheap.

`assistant-run` treats the runner as a choice (`claude` or `pi`) behind one
contract: the same prompt files, the same tools server, and the same assertion
that the exposed tool list is exactly the tools server's verbs. Phase 1 builds
the `claude` runner. A `pi` runner is added when another provider is wanted
(Pi with an API-key provider has none of the subscription concerns above) or
when phase 7 needs pi-guard; **Verify** how Pi reaches the tools server
(`@earendil-works/pi-mcp`) and that it exposes no built-in tools in that mode.

This is a personal tool for one user. Anything serving other people needs API-key
authentication.

## Principles

- **The tools server is the security boundary.** Gmail permission scopes cannot
  express "draft but never send", so the tools server enforces it in code.
- **Email and LinkedIn content is untrusted input.** Any message may try to steer
  the agent. With no send, forward, or open-web verbs, the worst outcome of a
  successful injection is a bad draft that the user sees before anything leaves.
- **Reversible actions only.** Trash (30-day Gmail recovery), never permanent
  delete. Drafts, never sends. LinkedIn replies are pasted and sent by the user.
- **Fail loudly.** A verb that meets unexpected data (an unparseable notification,
  a changed LinkedIn page, an expired token) returns an error and reports it in
  the digest instead of skipping silently.
- **Everything is audited** by the tools server, in storage the agent cannot write.

## Architecture

```
Host: EC2 t4g.small (Ubuntu) — or the Mac for phases 1–4
├─ systemd timer → assistant-run (scheduled, headless `claude -p`)
├─ tmux: interactive `claude` session with the Telegram channel (phone chat)
├─ tools   MCP server (Streamable HTTP on localhost, bearer token);
│          holds the Gmail token; writes the audit log; sends the digest
└─ egress allowlist (Anthropic API, api.telegram.org, gmail.googleapis.com)
Secrets Manager → Gmail OAuth client + refresh token (read by tools at start)
S3 with Object Lock (or CloudWatch Logs) → audit log, trash reports
SSM Session Manager for administration; no inbound ports
```

- The `claude` processes and the tools server run as **different Unix users**.
  The agent user cannot read the tools server's token, volume, or audit log.
- Require IMDSv2 with hop limit 1; give the agent user no AWS credentials. Only
  the tools server's start-up reads the Gmail secret.
- Encrypt the EBS volume: Claude Code transcripts on disk contain email text.

### Scheduled runs (headless)

Authentication: `claude setup-token` (Pro/Max/Ultra/Team/Enterprise) prints a
one-year OAuth token, documented for "CI pipelines and scripts where browser
login isn't available". Store it as `CLAUDE_CODE_OAUTH_TOKEN` for the agent user
only. `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, and `apiKeyHelper` take
precedence over it and would bill the API instead, so `assistant-run` unsets
the first two and fails if `apiKeyHelper` is configured. Do not use `--bare`:
it ignores OAuth credentials.

`assistant-run` runs from a dedicated empty directory (a `-p` run in a folder
would load that folder's hooks and `.mcp.json` without asking):

```bash
claude -p "$(cat prompts/triage.md)" \
  --strict-mcp-config --mcp-config ./assistant-mcp.json \
  --tools "" \
  --allowedTools "mcp__tools__*" \
  --permission-mode dontAsk \
  --output-format stream-json
```

- `--tools ""` removes every built-in tool (Bash, Edit, Write, WebFetch,
  WebSearch, and the rest); `--strict-mcp-config` loads only the tools server;
  `dontAsk` denies anything that would prompt.
- **Verify** from the `system/init` event of `stream-json` output that the tool
  list is exactly the tools server's verbs (including whether the Agent tool
  survives `--tools ""`). `assistant-run` asserts this on every run and fails
  otherwise.
- **Verify** that user-level `~/.claude` settings, hooks, and plugins for the
  agent user add nothing; the agent user's home holds no Claude configuration
  beyond what this plan installs.
- Schedules: every 30 minutes (triage, draft, queue, propose junk) and daily at
  08:00 (digest).

### Review surface

- **Gmail drafts** appear in Gmail itself.
- **The digest** (pending drafts, trash report with reasons, LinkedIn messages
  with drafted replies and conversation links) is sent by the tools server's
  `send_digest` verb to one fixed destination set in tools-server config: a
  Telegram chat ID via a send-only bot, or the user's own email address. The
  agent cannot choose the recipient.

### Chat from the phone (optional)

Two documented options, both requiring a long-running interactive session
started with the same tool restrictions, and a full `/login` claude.ai session
(the setup-token does not establish Remote Control; channels auth with a
setup-token is unconfirmed):

- **Telegram channel** (research preview): the official
  `telegram@claude-plugins-official` plugin (needs Bun), started with
  `claude --channels plugin:telegram@claude-plugins-official`, paired to the
  user's Telegram account. Its reply tool messages only paired accounts.
- **Remote Control**: `claude --remote-control`, driven from the Claude mobile
  app. The first start asks for confirmation in the terminal; the transcript is
  stored on Anthropic's servers while connected.

**Verify** how long a `/login` session lasts unattended; an expiring login
disconnects the session, so the scheduled runs (setup-token) stay the backbone
and phone chat is a convenience.

## Tools server (v1 verbs)

| Verb                             | Does                                                                          | Cannot                                 |
| -------------------------------- | ----------------------------------------------------------------------------- | -------------------------------------- |
| `inbox_search`, `read_thread`    | Read Gmail                                                                    | —                                      |
| `create_draft({threadId, body})` | Gmail draft replying in an existing thread, recipients taken from that thread | Send; add or change recipients         |
| `trash({ids, reason})`           | Move to Trash; append each item and reason to the trash report; daily cap     | Permanently delete; exceed the cap     |
| `linkedin_inbox()`               | Return new LinkedIn messages (source: see phases 3 and 6)                     | Contact LinkedIn                       |
| `queue_for_review({item})`       | Add a draft or decision to the review queue                                   | —                                      |
| `review_status()`                | List queued items and their state                                             | —                                      |
| `send_digest({body})`            | Send the digest to the configured destination                                 | Choose or change the destination       |

Implementation notes:

- TypeScript with the official MCP SDK, matching this repo's tooling. One object
  argument per verb; schemas are the single source of truth for both MCP tool
  definitions and runtime validation.
- Gmail OAuth uses a personal Google Cloud project. Testing-mode refresh tokens
  for external apps expire after 7 days; move the OAuth app to production
  (unverified, owner clicks through the warning) before relying on scheduled runs.
- Daily caps, the review queue, and the audit log live in the tools server's own
  storage and are shipped to S3; the agent user cannot read or write them.

## LinkedIn

LinkedIn offers no messaging API to individual accounts (partner programs only).

### Route A (default): notification emails

LinkedIn can email a notification for each new message, usually containing the
message text (sometimes truncated) and a link to the conversation. `linkedin_inbox`
parses those emails from Gmail. No LinkedIn session exists anywhere in the system.
Limits: truncated long messages, no thread history, user sends replies.

### Route B (opt-in): read-only Playwright reader on the Mac

A Playwright script that opens the LinkedIn messaging inbox in a persistent,
headed browser profile and extracts unread conversations. This is automated
access, which LinkedIn's User Agreement prohibits; the account risk (warnings,
restriction) is the user's explicit decision to accept before this phase starts.

Constraints:

- **Runs on the Mac, never on EC2.** A residential IP and a real headed browser
  are far less likely to be flagged than datacenter headless traffic, and the
  logged-in session (which can send messages and edit the profile) never leaves
  the machine.
- **The user signs in by hand** in the script's persistent profile. The script
  never types credentials and never handles a checkpoint or CAPTCHA: on any
  login, checkpoint, or verification page it stops and reports.
- **Read-only by construction.** Navigation only to the messaging inbox and
  thread URLs; no clicks other than opening a thread, no typing, no form
  submission. Opening a thread marks it read on LinkedIn; accept that or limit
  extraction to the previews in the inbox list.
- **Low frequency.** A few runs a day with jitter, via launchd, capped to N
  threads per run.
- **Fail loudly on selector drift.** Missing expected elements is an error in the
  digest, not an empty result.
- **Handoff to the tools server** without opening an inbound port: the script
  writes a JSON batch to a single S3 prefix using an IAM user that can only
  `PutObject` there; the tools server reads and deletes processed batches. While
  everything runs on the Mac, it writes to a local directory the tools server reads.
- The agent never sees the browser or the profile; it only receives extracted
  text through `linkedin_inbox`.

## Phases

1. **Local, read-only.** Tools server with `inbox_search`, `read_thread`,
   `queue_for_review`, `send_digest`; `assistant-run` on the Mac via launchd,
   with the tool-list assertion. Verify the Claude Code items above.
2. **Drafts.** `create_draft` with thread-recipient enforcement; behavioral tests
   through the MCP entry point against a dedicated test Gmail account.
3. **LinkedIn via notification emails** (route A).
4. **Trash with reports.** `trash` with daily cap and digest report; tests prove
   permanent delete is unreachable.
5. **Move to EC2**: separate Unix users, systemd timer, egress allowlist,
   Secrets Manager, IMDSv2 hop limit, S3 audit sink, SSM-only access. Optional
   phone chat (Telegram channel or Remote Control).
6. **Optional: LinkedIn Playwright reader** (route B), after the user accepts the
   account risk.
7. **Later: broader tools under Pi and pi-guard.** Only if the agent gets a shell,
   browser, or code execution. Pi hosts the same tools server, with pi-guard (and
   eventually the harness-agnostic guard daemon,
   `home/.pi/agent/packages/pi-guard/plans/harness-agnostic-guard-server.md`)
   gating the new tools. That plan is macOS-local; a Linux host needs a
   non-Seatbelt sandbox backend and a remote approval channel.

Job applications stay out of scope until after phase 7: at most, the agent
prepares an application packet (tailored résumé, cover letter, answers) into the
review queue and the user submits.

## Open questions

- Code location: a new repository, or a directory in this one.
- Digest destination: Telegram send-only bot or the user's own email.
- Whether phone chat is wanted, and through channels or Remote Control.
- Junk criteria for phase 4 (senders, labels, heuristics) and the daily cap.
- Subscription headroom: whether a 30-minute triage cadence fits comfortably in
  the plan's usage limits alongside interactive coding use.
