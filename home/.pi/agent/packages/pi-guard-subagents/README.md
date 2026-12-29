# pi-guard-subagents

Permission-aware, auditable subagent delegation for [Pi](https://pi.dev). This
package bundles the `subagent` extension and integrates with `pi-guard`, so
worker processes run under an explicit permission posture instead of merely
inheriting the main session's defaults.

## Install

> **Security:** a subagent can use your provider credentials, but receives only
> explicitly approved extensions. Review agent prompts, use trusted packages
> only, and treat project-local agents as repository-controlled code.

Install pi-guard first to enforce worker profiles and declared write scopes,
then install this companion package:

```bash
pi install npm:@trogers1/pi-guard
pi install npm:@trogers1/pi-guard-subagents
```

Use `pi install -l` instead to put either package in the current project's Pi
settings. Pin releases for reproducible setups, for example
`pi install npm:@trogers1/pi-guard@0.1.0` and
`pi install npm:@trogers1/pi-guard-subagents@0.1.0`. Before restarting Pi, create
`model-profiles.json` in Pi's agent directory (`~/.pi/agent`, or
`$PI_CODING_AGENT_DIR` when set) as described under [Model profiles](#model-profiles):
Pi refuses prompts while it is missing. This repository's setup links it for you.

pi-guard is mandatory for delegation. Every child is launched with an explicit
pi-guard extension and a snapshotted profile/loadout; launches fail closed if
the guard runtime cannot be resolved.

## Messaging integration tests

`npm test` runs the deterministic public Pi/tmux lifecycle tests and skips paid
messaging cases by default. Keep `PI_LIVE_MESSAGES` unset for offline checks.
The messaging tests cover execution, an exact-ID reply derived from the received
question, child completion, and acknowledgment ordered after the matching delivered
completion/handoff—not just generated tool-call text or registry flags. Actual parent
and child provider/model identities are checked independently of requested loadouts.
Offline negatives cover early acknowledgments, missing received question identity,
wrong observed child identity, truncated output, startup/deadline failures, malformed
persisted observations and refusal to delete a mismatched authority file.

Live tests require **fresh explicit authorization** and an existing working Pi,
tmux, zsh, sibling guard/Claude packages, and normal provider authentication.
Choose an approved cheap OpenAI model and a Claude bridge Haiku model, including
their provider prefixes, in `PI_LIVE_OPENAI_MODEL` and `PI_LIVE_CLAUDE_MODEL`.
From this package directory, select exactly one direction:

```bash
PI_LIVE_MESSAGES=1 \
PI_LIVE_MESSAGE_DIRECTION=openai-to-claude \
PI_LIVE_OPENAI_MODEL="${PI_LIVE_OPENAI_MODEL:?Set an approved cheap OpenAI model}" \
PI_LIVE_CLAUDE_MODEL="${PI_LIVE_CLAUDE_MODEL:?Set an approved Claude bridge Haiku model}" \
npm test -- tests/public-lifecycle.test.ts -t '^public bidirectional messaging live ' --retry=0
```

Run `claude-to-openai` separately only if authorized; do not run both directions
concurrently. The centralized timing configuration reserves 60 seconds for execution
starting **before** tmux startup, 15 seconds for shutdown, 5 seconds for final validation,
and 10 seconds of runner headroom (90 seconds total), with no test retries. Each external
command is asynchronous and capped at two seconds or its remaining phase budget,
whichever is smaller. A startup timeout does not prove that no server was created. The dedicated tmux server sets
`CLAUDE_CODE_MAX_OUTPUT_TOKENS=256`; there is no equivalent OpenAI or cross-process
request budget. A test run is not a count of the SDK's internal HTTP requests or
retries. The 256-token native cap can truncate a tool call, which is a **failure**,
not evidence that the child launched. No higher-cap fallback is attempted.

The fixture preserves normal HOME/authentication and guard policy. Parent and
child Pi sessions stay in its disposable workspace. Observation validates captured
JSONL bytes before opening only a disposable copy through the host session API.
While running, only an unfinished final fragment is deferred; final acceptance uses
strict reads of the original sessions after verified shutdown. Observation does not
repair producer files or discard malformed complete records.

Failures emit bounded, schema-checked metadata: separate execution, acceptance,
shutdown, final-validation and deletion outcomes, model-match flags, known stop
reasons, block counts and known-tool result counts. Reporting failures remain
visible without replacing the primary failure. Reports never include prompts,
text/thinking, arguments, result bodies, original errors or arbitrary provider
metadata strings. Diagnostics do not bypass any acceptance or cleanup gate.

Shutdown binds the exact owned socket and age-gated process identities, verifies
ancestor-first stopping, recursively discovers descendants until quiescent, and uses
SIGKILL without resuming termination handlers. Verified nonroot zombie leaves under
stopped ancestry are already nonexecuting and are never signaled. Their identity and
terminal state remain checked; disappearance or reparenting is accepted only after
deliberate parent termination. Authority/workspace deletion requires
verified exit or nonexecuting zombies for the recorded identities and production
validation of the exact test-owned authority files. Ambiguous ownership, clock changes,
shutdown failures and authority mismatches retain artifacts. This closes the observed
teardown-spawning race; it is **not** atomic PID-safe signaling or containment of a
process that daemonized before observation. The fixture never enumerates normal HOME
sessions or unrelated authority records. No configuration edits, credential copies, or native-tool/MCP
approval environment overrides are needed. Successful offline tests do not establish
paid-provider acceptance or subscription entitlement.

## Release (maintainers)

This package is published independently. From a clean checkout, verify the
package, inspect the tarball, bump its version, and publish it only after the
matching pi-guard release is available:

```bash
cd home/.pi/agent/packages/pi-guard-subagents
npm ci
npm test
npm pack --dry-run
npm version <new-version>
npm publish
```

An npm account authorized for `pi-guard-subagents` is required. Validate a
release without changing settings via
`pi -e npm:@trogers1/pi-guard-subagents@<version>`; use `-e` for pi-guard too when
checking their integration.

The interactive lifecycle is a selective current-Pi port of local
`amosblomqvist/pi-interactive-subagents` commit
`c3e8b53c0754ae5ccc19fdab5a7481ec039bc2f7` (tmux/activity/status/session
patterns), adapted to retain pi-guard's explicit loadouts and permission model.
The package remains the sole active subagent extension; it does not load a
second interactive-subagents package.

Forked from pi's `examples/extensions/subagent` with additions:

- **Child-pane shortcut fallback.** The tool-details toggle responds to `Alt+T` and the macOS-safe `Ctrl+Shift+T`.
- **Interactive tmux lifecycle.** Child processes run in their own tmux pane,
  with a persistent registry/loadout and no headless fallback. Pi must be
  started inside tmux (`tmux new -A -s pi 'pi'`). Children require `/bin/zsh`
  and read `.zshenv` through a non-interactive, non-login shell before Pi starts.
  Keep `.zshenv` quiet and suitable for unattended execution. The wrapper passes
  tasks as literal arguments, never interpolated shell code; `.zshrc` is not read.
- **Persistent worker sessions.** Every worker runs under `--session-id <uuid>
--name subagent:<agent>:<label>`. The result tells you the id; inspect it live
  afterwards with `pi --session <id>` from the same project directory, or
  `/resume` from within pi.
- **Warm retries.** Pass a worker's `sessionId` back in a later call and it
  resumes _with its full context_ — correction rounds don't re-pay the ramp-up
  (re-reading files, re-deriving approach).
- **Handoff files.** Set `runDir` and each worker gets a markdown audit file
  (task, files changed, session id, timing, cost, final output) written by the
  extension, not the worker. Use `.pi/orchestration/<run-name>/` — that location
  is auto-gitignored.
- **Declared write scopes.** Per-task `writes` path prefixes let you plan
  non-conflicting parallel work. `pi-guard` blocks out-of-scope
  `write`/`edit` calls and Bash path references; results and handoffs retain an
  additional audit check for observed out-of-scope changes.
- **Nested-delegation guard.** Worker processes run with `PI_SUBAGENT_DEPTH=1`;
  the tool refuses to delegate from inside a worker, so costs can't fan out
  recursively.
- **Guarded interactive lifecycle.** Children run in dedicated tmux panes,
  report activity and terminal state through atomic sidecars, can ask sequential
  parent questions with `ask_question` (one unanswered at a time), and auto-close
  after normal completion. Parent watchers remain active until session shutdown.
  After a parent reload/restart in the same session, `subagent_message`
  reattaches the child's run watcher when answering, steering, or resuming it;
  `subagent` session resumes also attach a watcher. There is no automatic
  startup scan or recovery across different parent sessions.
- **Premature-exit detection.** A worker that exits 0 but whose last message
  ended mid-turn (`toolUse`) or truncated (`length`) is reported as failed,
  not completed, so the orchestrator resumes the session instead of trusting
  silence. Worker stderr is captured into the handoff file.
- **Orchestrate skill.** A companion skill at
  `~/.agents/skills/orchestrate/SKILL.md` drives the full plan.md →
  progress.md → dispatch → review → integrate loop.

## Layout

```
pi-guard-subagents/
├── package.json          # pi manifest (extensions + prompts)
├── extensions/
│   ├── index.ts          # the `subagent` tool
│   ├── agents.ts         # agent discovery (builtin < user < project)
│   ├── model-profiles.ts # model profile config and per-process selection
│   ├── model-profile-command.ts # --model-profile flag and /model-profile
│   └── handoff.ts        # handoff files, scope checks, files-changed extraction
├── agents/               # builtin agents, generated from home/.agents/agents (override by name in ~/.pi/agent/agents/)
│   ├── scout.md          # fast read-only recon          → tier: fast
│   ├── worker.md         # general implementation       → tier: default
│   ├── planner.md        # implementation plans         → tier: default
│   └── reviewer.md       # code review                  → tier: review
└── prompts/              # workflow presets (slash commands)
    ├── implement.md
    ├── scout-and-plan.md
    └── implement-and-review.md
```

## Agents

| Agent      | Purpose                                | Tier      | Profile             | Tools                                  |
| ---------- | -------------------------------------- | --------- | ------------------- | -------------------------------------- |
| `scout`    | Fast recon, returns compressed context | `fast`    | `builtin:read-only` | read, grep, find, ls, bash             |
| `explore`  | Open-ended exploration                 | `default` | `builtin:read-only` | read, grep, find, ls, bash             |
| `worker`   | General-purpose implementation         | `default` | `builtin:worker`    | (all defaults)                         |
| `planner`  | Implementation plans                   | `default` | `builtin:read-only` | read, grep, find, ls                   |
| `reviewer` | Code review                            | `review`  | `builtin:read-only` | read, grep, find, ls, bash (read-only) |

An agent sets either `tier:` or a fixed `model:` (not both); with neither it
inherits your pi default model. A tier resolves through the launching Pi
process's model profile at launch (see below). A `model:` with one `*` in the
id, such as `openai/gpt-*-sol`, resolves at launch to the catalog model whose
`*` part is the highest numeric version (`gpt-6.2-sol` over `gpt-6.1-sol`);
ids with other text there, like `-healthcare` variants, never match, and no
match stops the launch. `worker-sol` uses this; `worker-opus` pins
`claude-bridge/claude-opus-5-6` because the Claude CLI's `opus` alias still
lags Pi's catalog. To change a model or prompt, either edit the files here or drop a same-named file into
`~/.pi/agent/agents/` (user agents override builtins). Project-local agents live
in `.pi/agents/` and require `agentScope: "project"` or `"all"` plus a
confirmation prompt.

## Model profiles

`~/.pi/agent/model-profiles.json` (setup links it to the repository's
`home/.agents/model-profiles.json`) names profiles. Each maps the session's
`main` model (`provider/model`), the `default`, `fast` and `review` subagent
tiers, and the `opencode` model; `default` names the fallback profile. A minimal
standalone file:

```json
{
	"default": "mine",
	"profiles": {
		"mine": {
			"main": "openai/gpt-6.2-sol",
			"default": "openai/gpt-6.2-sol",
			"fast": "openai/gpt-6.2-sol",
			"review": "openai/gpt-6.2-sol",
			"opencode": "openai/gpt-6.2-sol"
		}
	}
}
```

Each Pi process selects one profile, independently of other processes:

1. `--model-profile <name>` at startup, or `/model-profile <name>` mid-session;
2. otherwise the repository default in `<git-common-dir>/pi-model-profile`,
   shared by every worktree and never committed (`/model-profile --save-repo <name>`);
3. otherwise the global `default`.

A fresh session, including `/new`, switches to the profile's `main` model unless
`--model` or `--provider` was given; a resumed or forked session keeps its
recorded model. The status line shows `models: <name>`, and `/model-profile`
with no argument shows the mapping. A selection snapshots its models, so edits
to the file take effect at the next startup or `/model-profile`. An unknown
profile, invalid config, or unavailable `main` model stops startup and refuses
prompts instead of falling back. If `--save-repo` cannot publish the repository
default, the session is left unchanged. The repository is the one containing
the session directory; inherited `GIT_*` variables are ignored.

## Tool reference

One of three modes per call:

| Mode     | Parameters                    | Behavior                             |
| -------- | ----------------------------- | ------------------------------------ |
| Single   | `agent`, `task`               | One worker                           |
| Parallel | `tasks: [{agent, task, ...}]` | Up to 8 tasks, 4 concurrent          |
| Chain    | `chain: [{agent, task, ...}]` | Sequential, `{previous}` placeholder |

Optional per call: `runDir`, `agentScope`, `confirmProjectAgents`.
Optional per task/step (and single): `cwd`, `writes: string[]`, `sessionId`, `label`.

The extension injects the **resolved current agent catalog** into every parent
agent turn. It lists the exact usable names (including user overrides), their
purpose, model, profile, tools, and concrete single/parallel/chain calls. Use
one of these shapes when invoking the tool:

```ts
subagent({ agent: "scout", task: "Find the retry implementation and report the key files." });

subagent({
	tasks: [
		{ agent: "worker", task: "Add auth tests.", writes: ["tests/auth"] },
		{ agent: "reviewer", task: "Review the validation changes." },
	],
});

subagent({
	chain: [
		{ agent: "scout", task: "Map the cache implementation." },
		{ agent: "planner", task: "Write a plan using these findings: {previous}" },
	],
});
```

By default, calls resolve builtin and user agents (`agentScope: "user"`). To
use repository-defined `.pi/agents`, explicitly set `agentScope: "project"` or
`"all"`; those agents require confirmation by default. To steer a live child,
or safely resume a completed child, call `subagent_message({ name, message })`
with the persistent name from its launch or result. To answer a question, also
include the notification's `questionId`: `subagent_message({ name, message, questionId })`. Do not poll or sleep after launching: child questions and terminal
results are delivered automatically.

### Parent questions

A worker may call `ask_question({ question })` repeatedly in one attempt, waiting
for each answer before asking the next. Concurrent unanswered questions are
rejected. Each question notification includes a durable `questionId`; reply with
`subagent_message({ name, message, questionId })` to bind the answer to that exact
question. A stale ID fails without steering or resuming the worker. Omitting
`questionId` is only for steering/resuming: if a question is pending, the message
is rejected rather than implicitly answering it.

The latest question is discoverable at `<loadout>.question.json`. Each new question
also has a separate `<loadout>.questions/<questionId>.json` record and matching
`.json.reply` file, retained across further questions and warm resumes. Replies
must match both attempt and question IDs, so an earlier reply cannot unblock a
later question. The child marks the record answered after consuming the reply;
the durable reply itself is sufficient for the live watcher to recover an answer
if the parent's registry update was interrupted. Delivery claims and retries are
scoped to each question, not the whole attempt. Failed parent notifications
retain `questionDeliveryFailure` in the registry until delivery succeeds. Warm resume clears the latest
pointer and registry question state but preserves these history files.

**Breaking API/protocol change:** answers now require `questionId`. Question
and reply records use protocol version 2; version-1 or ID-less sidecars are
invalid and are not migrated or interpreted as the new protocol. Stop existing workers before upgrading, then reload/restart the
parent and launch fresh workers. Parent and child runtimes must be upgraded
together; a running child retains the code it originally loaded. There is no
compatibility fallback. After parent reload/restart, interacting with an existing
child via `subagent_message` reattaches its owned run watcher idempotently, so
pending questions and terminal outcomes can be delivered automatically again.
This is interaction-triggered reattachment, not automatic startup reconciliation;
untouched runs remain unwatched, and another parent session cannot adopt them.
Mismatched or malformed reply records fail loudly rather than being ignored or
satisfying another question.

For integrations using the exported watcher helper, `watchRegistry` now takes
one options object
(`{ file, onCompletion, onQuestion, onLoadFailure, intervalMs }`). Its callbacks
also take one event object: `{ child, signal, registry }` for completion,
`{ child, question, registry }` for a question, and `{ file, failure }` when the
registry cannot be loaded. The parent receives that last one as a message, once
per distinct failure, because the run's results cannot be delivered until it is
fixed.

Every result ends with metadata lines the orchestrator uses:

```
session: `1f4e…` — inspect/resume: `pi --session 1f4e…` (from the worker's cwd)
handoff: .pi/orchestration/add-caching/handoff-01-worker-redis-cache.md
files changed (write/edit): src/cache.ts, src/store.ts
⚠ OUT-OF-SCOPE EDITS (...): README.md        ← only when writes was declared
```

## Orchestration skill

For big multi-part goals, load the `orchestrate` skill (`/skill:orchestrate` or
just prompt for it). It drives this loop:

1. Create `.pi/orchestration/<run-name>/`.
2. Write `plan.md` (source of truth) and `progress.md` (task ledger with `writes`
   scopes and dependencies).
3. Dispatch independent tasks in parallel, dependent tasks sequentially.
4. Review each result, then update `progress.md`.
5. Use warm `sessionId` resumes for correction rounds (max 2 per task).
6. Stop when `progress.md` is fully checked off and final verification passes.

You can also drive the same loop manually without the skill; the skill just
encodes the discipline.

## Permission awareness

Workers are spawned as `pi` subprocesses, so they load `pi-guard` and run
under its policy. The packages integrate through two environment variables:

1. **Parent permissions profile.** The extension exports the parent session's
   active profile as `PI_SUBAGENT_PROFILE`, so workers keep the parent's policy
   when a persisted worker session is resumed. An agent's `profile:` frontmatter
   is only the fallback when `pi-guard` is not loaded in the parent.
   - With `pi-guard`, every worker inherits the parent's active profile.
   - Without it, `scout`, `planner`, and `reviewer` fall back to
     `builtin:read-only`; `worker` falls back to `builtin:worker`.

2. **Per-task write-scope enforcement.** When a task declares `writes`, the
   extension exports the entries as comma-separated
   `PI_SUBAGENT_PERMISSIBLE_GLOBS`. `pi-guard` denies `edit`/`write`
   calls, Bash path references, and Bash output redirections outside those scopes. Plain path entries include their
   descendants; glob entries are matched as written. If `writes` is omitted,
   the selected profile's normal write policy applies.

The extension records only paths directly observed in `write`/`edit` tool
calls. Git status and diff snapshots are deliberately not used for attribution:
concurrent panes make repository state ambiguous, and scope enforcement belongs
at the pi-guard tool boundary. Handoffs label these entries as tool-observed.

Write scopes are defense in depth, not a complete process sandbox: commands can
have implicit filesystem effects that contain no path token for the Bash gate
to inspect. Continue reviewing worker diffs. The planned OS sandbox in
`pi-guard` will provide kernel-level containment for subprocess trees.

## Workflow examples

### 1. Quick recon (cheapest win)

Keep the big model's context small by delegating exploration:

```
Use the scout to find everywhere session retry logic lives, and report the key files and functions
```

You get a compressed report; the main context never absorbs the files the scout
read.

### 2. One-off delegation

For a self-contained implementation chunk:

```
Delegate to the worker: add an in-memory LRU cache to src/store.ts following the
pattern in src/cache-utils.ts. Verify with `npm test -- store`.
```

Do it directly instead when the task is trivial — delegation overhead (brief +
ramp-up + your review) exceeds the savings on small work.

### 3. Implement → parallel review rounds

The preset `/implement-and-review` runs this, but the manual form shows the
mechanics. Each review round follows the `review-policy` skill: a frozen change
set, two independent reviewers in parallel (correctness and reuse emphases),
a security reviewer when `security.md` triggers match, and reconciliation
before any fix. There are at most five rounds:

1. `subagent { agent: "worker", task: "…" }` → result includes worker session `1f4e…`
2. Freeze the diff and launch both reviewers in one call:
   `subagent { tasks: [{ agent: "reviewer", task: "Correctness emphasis: review the frozen diff for …" }, { agent: "reviewer", task: "Reuse emphasis: …" }] }`
3. Reconcile: each reviewer assesses the other's findings. Resume the worker
   with only the agreed corrections, then resume the same reviewer sessions
   against the new frozen diff. If the fifth round still requests changes,
   stop and report `ABORT` with the remaining findings.

Warm worker and reviewer resumes retain context, so correction rounds cost a
fraction of fresh sessions. Approval always comes from every reviewer's
post-fix verdict, never only from the worker's verification.

### 4. Parallel tasks with write scopes

For independent chunks, one call, up to 4 running concurrently:

```
Run these as parallel subagent tasks with disjoint writes scopes:
- worker: add tests for src/auth/*       writes: ["src/auth", "tests/auth"]
- worker: add tests for src/billing/*    writes: ["src/billing", "tests/billing"]
- scout: map the deploy pipeline         (no writes — read-only)
```

Overlapping `writes` across parallel tasks is how you get merge mush — declare
them and watch for `⚠ OUT-OF-SCOPE EDITS` in results. Once the permission-aware
integration is in place, those edits will be blocked at the tool layer instead
of just flagged.

### 5. Audited run with handoff files

Add `runDir` and every worker leaves a markdown audit trail:

```
subagent {
  tasks: [ ... ],
  runDir: ".pi/orchestration/add-caching"
}
```

`.pi/orchestration/` gets a `*` `.gitignore` automatically. Each `handoff-*.md`
records the task, files changed, session id, duration, cost, and final output —
enough to reconstruct who did what and to resume any worker afterwards.

### 6. Full orchestration loop

Load the `orchestrate` skill and ask it to coordinate, or prompt manually:

```
Goal: split the monolithic settings module into per-domain modules.

1. Write .pi/orchestration/settings-split/plan.md with the goal and approach,
   and progress.md with a task checklist. Each task gets a declared writes scope.
2. Run independent tasks as parallel subagent workers with
   runDir .pi/orchestration/settings-split.
3. As each finishes, review its result (read the diff for risky ones), update
   progress.md, and spawn correction rounds via sessionId resume where needed.
4. Stop when progress.md is fully checked off. Max 2 correction rounds per
   task — after that, report back to me instead of retrying.
```

The plan/progress files are _for you and crash recovery_; the orchestrator gets
results directly from tool results, so don't have it re-read handoff files
unless the session was interrupted.

### 7. Presets

```
/scout-and-plan add Redis caching to the session store     # scout → planner (no changes)
/implement add Redis caching to the session store          # scout → planner → worker
/implement-and-review add input validation to API routes   # worker → parallel review-policy rounds (max 5)
```

## Cost guidance

- **Delegate chunky, well-specified work.** A worker pays ramp-up (system prompt
  - orienting reads) every fresh session; below a few minutes of equivalent
    main-model work, delegation loses money.
- **Prefer warm resumes over fresh workers** for correction rounds — that's the
  biggest single lever.
- **Review cheaply.** Scan the worker's structured summary + `git diff --stat`;
  only read full diffs for risky tasks, or delegate review to the `reviewer`
  agent.
- **Watch the totals.** Every result shows per-worker turns/tokens/cost and
  parallel/chain modes show aggregate cost. If a worker's cost rivals what the
  main model would have spent, the task was too small or the brief too vague.

## Security notes

- Workers retain `--no-extensions`, with explicit pi-guard, child runtime,
  permitted tool backings, and (only for an explicitly selected provider) a
  parent-approved provider adapter. Packages are never inherited automatically.
  The runtime enforces the parent's tool allowlist even if an adapter registers
  additional tools.
- The reviewed provider mapping currently contains only `claude-bridge`, resolved
  to sibling `pi-claude/extensions/index.ts`. Loading that adapter in the parent
  calls the shared `./provider-extensions` approval contract. Approval uses a
  request/reply exchange over Pi's runtime-owned event bus, not environment
  variables or a module singleton. Removing the adapter and reloading revokes
  authority; an inherited approval variable grants nothing. Agent frontmatter
  cannot approve extensions. Other models keep their existing loadout.
- Provider identity (canonical entry plus a deterministic digest of every
  recursively sorted `extensions/**/*.ts` production module, `package.json`,
  `package-lock.json`, and the imported shared
  `pi-guard-subagents/extensions/interactive/provider-extensions.ts` source)
  is persisted with the loadout and
  protected parent/chain authority. The adapter captures this identity at
  activation; changes before the first child or a later resume fail closed.
  Launch/resume also requires the live parent adapter. Old loadouts missing the
  required `providerExtensions` field are rejected, not migrated.
  Installed transitive dependency contents remain trusted: the digest binds the
  dependency lock, not every file under `node_modules`. The manifest must expose
  exactly the reviewed entry. Regular `README.md` documentation is explicitly
  allowed and excluded from executable identity; symlinked documentation,
  symlinks, special files, and other non-`.ts` files in the production extension
  tree are rejected. After an intentional
  adapter/lock update, launch a newly approved child instead of resuming the old
  loadout. The old child's result is still delivered, and other children in the
  session can still be messaged. A child that is still running can also be steered
  or answered; only starting a new attempt is refused.
- Project-local agents (`.pi/agents/`) are repo-controlled prompts; they're only
  loaded with `agentScope: "project"`/`"all"` and prompt for confirmation by
  default.
- Nested delegation is hard-disabled via `PI_SUBAGENT_DEPTH`, so a compromised
  or confused worker can't fan out more workers.

## Runtime requirements

- **Breaking minimum: Pi 0.99.1 or newer.** Guard and agent-catalog instructions
  require structured prompt sections so transcript-based providers receive them
  without duplicates. Missing/invalid structured sections throw an error; there
  is no legacy text-prompt fallback. Development Pi dependencies are pinned to
  the minimum supported host.
- `tmux` is required; there is no headless fallback. Start Pi inside tmux,
  for example `tmux new -A -s pi 'pi'`.
- Resumes use the original persisted loadout and cannot widen profile, tool,
  extension, or write-scope permissions.
- Handoffs describe runtime-observed events and do not use Git status or diff
  snapshots for attribution.
