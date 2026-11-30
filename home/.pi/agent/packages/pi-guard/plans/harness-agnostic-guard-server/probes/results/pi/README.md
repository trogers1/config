# Pi probe results (Phase 1 steps 3 and 4)

Run 2026-11-06 on macOS 27.2 (Apple M5), outside any agent sandbox.

- Pi 1.3.0, managed release binary
  `~/.pi/agent/install/releases/1.3.0/node_modules/.bin/pi`, run directly
  (not through `~/.pi/agent/bin/pi`)
- Node v24.15.0 (nvm), tmux 3.6a
- pi-guard from this worktree at guard-server `8e5f53e`
  (`extensions/guard.ts`, dependencies from `npm ci`)

## Method

Every run uses `env -i` with a throwaway `HOME`, `PI_CODING_AGENT_DIR`,
`TMPDIR`, and workspace under `$TMPDIR/pi-guard-probes/<case>`, plus
`--offline`. Nothing reads or writes `~/.pi/agent`. There are no model calls:
[`extensions/scripted-provider.mjs`](../../pi/extensions/scripted-provider.mjs)
registers provider `probe`, model `scripted`, which serves the tool calls in
the case's `scenario.json` (step = number of assistant messages so far). Real
pi-guard runs use a disposable `PI_GUARD_PROFILE_CONFIG` whose only profile
makes every Bash command ASK (`sandbox: false`).

Ground truth is the filesystem: the file a `write` produced, or whether
`touch sentinel` ran. Only the two event logs cited below remain in [`raw/`](raw/); see
[`../README.md`](../README.md) for the full raw output. The one-line-per-case log is
[`results.txt`](results.txt).

```sh
cd plans/harness-agnostic-guard-server/probes/pi
sh 10-ordering-and-mutation.sh      # probes 1, 2
sh 30-rpc-ui-and-posture.sh         # probes 3, 5 (RPC/print/json)
sh 40-load-failures-and-blocking.sh # probes 4, 6
sh 50-posture-tui-reload.sh         # probe 5 (TUI: /reload, /new)
```

"Guard needs" is what a daemon-backed Pi adapter must be able to rely on.

## 1. Input mutation by a later `tool_call` handler

`guard-standin.mjs` (A) allows `write` only to `X`; `mutator.mjs` (B) rewrites
`event.input.path` to `Y`.

| Case | Load order                                          | Observed                                                                      | Guard needs                         |
| ---- | --------------------------------------------------- | ----------------------------------------------------------------------------- | ----------------------------------- |
| M1   | A, B; model writes X                                | A allows X, B rewrites, **Y.txt written**                                     | FAIL: decision not binding          |
| M2   | A, B; model writes Y; B would return `block: false` | A blocks; B never runs (dispatch returns on the first block); nothing written | PASS: a later handler can't unblock |
| M3   | B, A                                                | B rewrites to Y, A sees Y and blocks                                          | PASS: last handler sees final       |

`runner.js` `emitToolCall` iterates extensions in load order, each extension's
handlers in registration order, and returns on the first `block`. Pi executes
the mutated args object without re-validation (as the `.d.ts` states).

## 2. Can Guard run last, or bind the input at execution?

| Case | Setup                                                                    | Observed                                                 | Guard needs                      |
| ---- | ------------------------------------------------------------------------ | -------------------------------------------------------- | -------------------------------- |
| O1   | A registers its handler in `session_start` (after B's factory)           | still A then B; Y written                                | FAIL: no late-registration trick |
| O2   | A unsubscribes and re-registers every `before_agent_start`               | still A then B; Y written                                | FAIL: order is per extension     |
| O3   | A in settings `extensions`, B via `-e`                                   | B then A (CLI `-e` loads before settings); A blocks      | load order decides               |
| O4   | B in settings, A via `-e`                                                | A then B; Y written                                      | FAIL for Guard via `-e`          |
| O5   | B as trusted project extension (`--approve`), A via `-e`                 | A then B; Y written                                      | FAIL                             |
| W1   | A re-registers `write` with an `execute()` that re-checks the args       | tool_call allows X, B rewrites, A's execute refuses Y    | PASS: execution-time binding     |
| W2   | A and B both re-register `write`, A loaded first                         | A's `execute` runs (first registration wins, no warning) | PASS while Guard loads first     |
| W3   | Same, B loaded first; B also mutates                                     | B then A in tool_call; A blocks                          | PASS (by tool_call order)        |
| W4   | B loaded first owns `write`; B does not mutate input                     | A allows X, **B's execute writes Y**; A's never runs     | FAIL unless ownership checked    |
| W5   | A (first) registers `write` in its factory, B (later) in `session_start` | A owns `write`; X written                                | PASS                             |
| W6   | B (first) registers in `session_start`, A (later) in its factory         | **B owns `write`**; Y written                            | FAIL unless ownership checked    |
| W7   | A (first) registers in `session_start`, B (later) in its factory         | A owns `write`; X written                                | PASS                             |

Load order observed (factory events in `raw/L-approve/events.jsonl` and
`raw/L-trust-veto-approve/events.jsonl`): explicit `-e` paths, then trusted
project extensions, then settings `extensions`, then agent-dir extensions.
A tool name's **first** registration wins silently, and "first" follows that
extension load order, not registration time: an earlier-loaded extension that
registers `write` in `session_start` still owns it over a later-loaded one
that registers in its factory (W5–W7; production pi-guard registers `bash` in
its factory). `pi.getAllTools()` reports each tool's
`sourceInfo.path`, so Guard can detect that it does not own a tool (W4 logs
`write` owned by `mutator.mjs`).

Conclusion: Pi gives no last-handler guarantee. Guard can be last only by
being the last-loaded extension, which a later settings or project extension
defeats. The enforceable path is to own every governed tool's `execute()`
(re-register the built-ins, as Guard already does for `bash`) and re-check the
final args there, plus a startup/turn check that `getAllTools()` attributes
each governed tool to Guard, failing closed otherwise. Guard must load before
any other extension that registers a governed tool name.

Consequence for plain sessions: Guard is loaded today from a settings
`packages` entry, so a trusted project extension (`--approve`) loads before
it and can own a governed tool (inferred from load order and W5–W7, not run directly). The ownership check must therefore fail
closed for project-owned tools as well. `-ne -e <guard>` avoids this: with
`-ne --approve` only the `-e` extension loads (`L.no-extensions+approve`).

## 3. Extension UI by mode, and pi-guard's ASK under RPC

`ui-probe.mjs` calls `custom()`, `select()`, `confirm()`, `input()` on a Bash
call. The RPC client answers per policy: `first`, `cancel`, or `ignore`.

| Mode        | `mode` / `hasUI` | `custom()`  | `select`/`confirm`/`input`                                           |
| ----------- | ---------------- | ----------- | -------------------------------------------------------------------- |
| rpc, cancel | `rpc` / true     | `undefined` | `extension_ui_request` sent; `undefined` / `false` / `undefined`     |
| rpc, first  | `rpc` / true     | `undefined` | requests sent; `"Allow once"` / `true` / `"probe"`                   |
| rpc, ignore | `rpc` / true     | `undefined` | requests sent; no answer; no host expiry within the probe's 5 s race |
| print       | `print` / false  | `undefined` | `undefined` / `false` / `undefined`, nothing sent                    |
| json        | `json` / false   | `undefined` | same as print                                                        |

Real pi-guard, every Bash command ASK:

| Case        | Observed                                                                                                                                                                                                               | Guard needs                             |
| ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------- |
| rpc, first  | No approval prompt is sent (`custom()` returns `undefined`, read as "No"). Then an `editor` request for steering text; the call fails "Command was not approved".                                                      | PASS fail-closed; ASK is unanswerable   |
| rpc, cancel | Same, without steering.                                                                                                                                                                                                | PASS fail-closed                        |
| rpc, ignore | The ASK already resolved as "No" (`custom()` returned `undefined`); the post-denial steering `editor` request was never answered and the tool call was still pending when the driver gave up at 20 s; sentinel absent. | PASS no effect; no host expiry observed |
| print       | `hasUI` false: denied without UI; exit 0, sentinel absent.                                                                                                                                                             | PASS                                    |

So under RPC an ASK can never be approved today, and no host expiry was
observed for an unanswered extension UI request (≥5 s for select, confirm,
and input; ≥20 s for the steering editor). In the daemon model the trusted UI answers instead of
`ctx.ui`, so RPC stops mattering for approval, but D19's "Pi keeps waiting"
holds literally: nothing in Pi expires a pending `tool_call`.

## 4. Extension load failures

Fixtures are generated at run time into `$WORK/broken/`: a missing path, a
parse error, a throw at import, a throwing factory, and a missing dependency.

| Where the extension is declared                        | Failure                                               | Observed (print, json, rpc, TUI)                                               | Guard needs |
| ------------------------------------------------------ | ----------------------------------------------------- | ------------------------------------------------------------------------------ | ----------- |
| `-e <path>`                                            | all five                                              | `Error: Failed to load extension "<path>": …`, exit 1, no session, no tool ran | PASS        |
| settings `extensions`                                  | throwing factory, parse error (only these two tested) | same: exit 1, no tool ran                                                      | PASS        |
| settings `packages` (local dir, how Guard loads today) | throwing factory, parse error (only these two tested) | same: exit 1, TUI exits 1                                                      | PASS        |
| settings `packages`, dir without a `pi` manifest       | —                                                     | exit 1, "Cannot find module"                                                   | PASS        |
| trusted project extension                              | throwing factory (only this one tested)               | exit 1                                                                         | PASS        |
| settings `extensions` entry whose **path is missing**  | —                                                     | **silently skipped**: exit 0, no stderr, Bash ran                              | **FAIL**    |
| settings `packages` entry whose **path is missing**    | —                                                     | **silently skipped**: exit 0, no stderr, Bash ran                              | **FAIL**    |

This corrects the Pi capability matrix: in Pi 1.3.0 an `-e` extension that
fails to load in any of the five ways aborts startup in every mode, and so do
the settings, package, and project failures listed above (other failure kinds
in those places were not tested) (the earlier "Pi drops an extension whose
factory throws" does not hold). The fail-open case is a configured path that
no longer exists, such as a broken `~/.pi/agent/packages/pi-guard` symlink.
A side finding: `.mjs` files in an extensions directory are not discovered
(only `index.ts`/`index.js` and direct `.ts`/`.js` files), while `-e x.mjs`
loads.

## 5. Posture across reload, new session, resume, and RPC

| Case                                                 | Observed                                                                                                                                                                                                           |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| RPC, `PI_GUARD_POSTURE=allow` at launch              | ASK auto-approved, sentinel ran, no UI request                                                                                                                                                                     |
| RPC, `PI_GUARD_POSTURE=deny`                         | denied, no UI request                                                                                                                                                                                              |
| RPC, `/posture allow` (prompt is handled as command) | ASK auto-approved                                                                                                                                                                                                  |
| RPC, `/reload`                                       | not a command in RPC: sent to the model as a prompt (`disposition: started`). Its `sentinel=ran` came from that prompt triggering scenario step 0 (bash), so it is **not** evidence that posture survives a reload |
| TUI, `/posture allow` then `/reload`                 | **posture survives**: ASK auto-approved, no dialog                                                                                                                                                                 |
| TUI, `/posture allow` then `/new`                    | **posture survives**                                                                                                                                                                                               |
| TUI, launch env `allow`, `/posture off`, `/reload`   | `off` survives (env var deleted); ASK dialog shown                                                                                                                                                                 |
| `/posture allow`, then a new process `--continue`    | posture lost (no session entry; 0 `posture` lines in the JSONL); ASK sent                                                                                                                                          |
| `/posture allow`, Bash child                         | child sees `PI_GUARD_POSTURE=allow`                                                                                                                                                                                |

Posture lives in `process.env`, so it survives every in-process runtime
replacement (`/reload` re-runs the factory, which re-reads the env) and leaks
to every Bash descendant, while a resumed session in a new process starts
without it. This confirms D14's premise (env is the carrier and children
inherit it).

## 6. Load blocking (D7)

Copies of `load-marker.mjs` were placed as a `-e` directory, a settings
`extensions` entry, a user `extensions/` directory, and a project
`.pi/extensions/` directory. Lists below are in factory (load) order: cli,
project, settings, user dir.

| Control                                                                                  | Loaded                                              |
| ---------------------------------------------------------------------------------------- | --------------------------------------------------- |
| default (print mode, `defaultProjectTrust` = ask)                                        | cli, settings, user dir (project skipped)           |
| `--approve`                                                                              | all four                                            |
| `--no-approve`                                                                           | cli, settings, user dir                             |
| `-ne`                                                                                    | cli only                                            |
| `-ne --approve`                                                                          | cli only                                            |
| `-e trust-veto.mjs` answering `project_trust` "no", with `defaultProjectTrust: "always"` | cli, settings, user dir (project refused)           |
| same, plus `--approve`                                                                   | all four; the `project_trust` handler is not called |
| `PI_CODING_AGENT_DIR` pointed at an empty dir                                            | cli only                                            |

MCP (user `mcp.json` stdio server that leaves a marker when its process
starts):

| Control                                      | Server process                                                     |
| -------------------------------------------- | ------------------------------------------------------------------ |
| default                                      | started at session start                                           |
| `--no-mcp`                                   | not started                                                        |
| `-ne`                                        | not started (built-in MCP is an extension)                         |
| `-e` extension calling `unregisterMcpServer` | started; `getMcpServers()` lists only extension-registered servers |
| `-e` extension registering `/mcp`            | **not started**: it replaces built-in MCP support                  |

What Guard can and cannot do from inside Pi:

- There is no load event or veto for another extension. Guard sees other
  extensions only through what they register (`getAllTools()`,
  `getCommands()` with `sourceInfo.path`); a handler-only extension is
  invisible.
- Project code can be refused per process by a `-e`/user extension's
  `project_trust` handler, but `--approve` on the command line bypasses
  handlers.
- MCP server processes can be owned by Guard: an extension that registers
  `/mcp` replaces built-in MCP, so no `mcp.json` server starts unless Guard
  connects it (for example after a load-time ASK).
- Everything else (user extensions, packages, settings) is controllable only
  from the launch: `-ne` plus explicit `-e` paths, `--no-approve`, `--no-mcp`,
  and a controlled `PI_CODING_AGENT_DIR`. A guarded Pi launch needs those
  flags; a plain `pi` cannot be made to refuse user extensions by Guard
  itself.

## Effects on the decision register

- **D7:** Pi can block loads only at launch (`-ne` + explicit `-e`,
  `--no-approve`, `--no-mcp`) or, for MCP, by Guard owning `/mcp`. A load-time
  ASK for other Pi extensions is not implementable inside Pi; it needs the
  launcher or the protected agent dir.
- **D10 / B3:** a plain `pi` with Guard in settings is fail-closed on load
  errors but fail-open when the configured path is missing, and a later
  extension can rewrite inputs or own a tool. Adding to the D10 residual: "a
  missing Guard package path silently starts unguarded", and "a trusted project
  extension loads before a settings-loaded Guard and can own a governed tool".
  `guard run pi` (or a protected agent dir) should pass `-ne -e <guard>` and
  check tool ownership.
- **Pi adapter design (Phase 4):** wrap `execute()` of every governed built-in
  (not only `bash`) and verify ownership through `getAllTools()`; `tool_call`
  alone is not binding.
- **D14:** confirmed: posture is carried in `process.env`, survives `/reload`
  and `/new`, is inherited by Bash children, and is lost on resume in a new
  process.
- **D19:** consistent with Pi: no host-side expiry was observed (≥5 s for
  select/confirm/input, ≥20 s for the steering editor). RPC cannot approve a
  Guard ASK at all today (`custom()` is `undefined`).
