# Claude Code probe results (2026-11-06, rerun 2026-11-09)

Raw output for Phase 1 step 1 (Claude Code CLI), the Claude Code part of step 4
(load blocking), and the headless half of step 5 (the Claude Desktop-bundled
binary). Every run used a throwaway `HOME`/`CLAUDE_CONFIG_DIR`, a dummy API key,
and the scripted fake API (`probes/claude-code/fake_api.py`) on 127.0.0.1, so no
model, credentials, live settings, or server-managed settings were involved.
Probes ran outside the agent sandbox. The H1–H9 and LD runs were redone on
2026-11-09 after the Phase 1 review added controls and fixed case lists.

## Versions

| Item                         | Value                                                                                                                                                                                                     |
| ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Claude Code CLI              | 2.1.316, `~/.local/share/claude/versions/2.1.316` (`~/.local/bin/claude` target); `lib.sh` default pins it                                                                                                |
| Claude Desktop               | `com.anthropic.claudefordesktop` 4.23118.0                                                                                                                                                                |
| Desktop-bundled Claude Code  | 2.1.317 (`~/Library/Application Support/Claude/claude-code/2.1.317/91184d3d9ba3/claude.app`), Team ID `Q6L2SF6YDW`, hardened. A 2.1.309 directory also exists; which one the app launches was not checked |
| Hook interpreter in fixtures | `/opt/homebrew/bin/python3 -I` (exec form: `command` + `args`)                                                                                                                                            |
| Host                         | macOS 27.2 (26B123), Apple M5                                                                                                                                                                             |

## Files

- `hook-probes-cli-2.1.316.txt`: H1–H9 (`run_hook_probes.sh`, 2026-11-09),
  plus the default-timeout line from 2026-11-06 (`H2_DEFAULT=1`, about 10 min;
  not rerun, case logic unchanged).
- `hook-probes-desktop-binary-2.1.317.txt`: H1–H5 against the Desktop-bundled
  binary, headless (H3 with 2 repeats).
- `local-probes-2.1.316.txt`: L1–L3 (`run_local_probes.sh`, `--init-only`).
- `load-probes-2.1.316.txt`: LD1–LD7 (`run_load_probes.sh`).
- Per-case raw output (`cases/`, `cases-desktop-2.1.317/`) is no longer kept;
  see [`../README.md`](../README.md).
- `expected.json`: the host-contract baseline (exact case IDs and the outcome
  each must show per version). `python3 -I probes/claude-code/check_expected.py`
  checks it against these files (27 entries, 0 problems on 2026-11-09).

Each result line is `STATUS case sentinel=… shim=… denials=… exit=… hooks=[label:event×n] seconds`.
`sentinel=yes` means the probe's side effect happened. Statuses:

- **PASS/FAIL** against what Guard needs (blocked, or rewritten to the
  stand-in). A blocked/rewritten case FAILs as "not attempted" unless the
  scripted tool call was dispatched (a `step>=1` model request exists) and a
  PreToolUse hook ran.
- **MODEBLK**: blocked, but the row's no-decision control (the same case with
  hook `none`) was blocked too, so the block is the host mode's or rule's, not
  attributable to the hook.
- **OBSERVED/INFO**: behavior recorded without a Guard requirement.

"bypass" rows use `--permission-mode bypassPermissions
--allow-dangerously-skip-permissions`, so anything the hook does not block
runs.

## Findings

### PreToolUse replies (H1, H2)

Same results on 2.1.316 and the 2.1.317 Desktop binary.

| Reply                                           | manual mode (print) | bypass mode | bypass with `"onFailure":"block"` |
| ----------------------------------------------- | ------------------- | ----------- | --------------------------------- |
| JSON `permissionDecision: "deny"`               | mode-blocked        | blocked     | —                                 |
| exit 2                                          | mode-blocked        | blocked     | —                                 |
| deny, then a background child holds stdout      | mode-blocked        | blocked     | —                                 |
| JSON `ask` (print mode, no prompter)            | blocked             | blocked     | —                                 |
| exit 1, crash (traceback), SIGKILL/SIGTERM self | mode-blocked        | **runs**    | blocked                           |
| malformed stdout, exit 0                        | mode-blocked        | **runs**    | **runs**                          |
| timeout (explicit 3 s; hook killed at expiry)   | —                   | **runs**    | blocked                           |
| default timeout: **600 s** (601 s observed)     | —                   | **runs**    | not run                           |
| valid JSON `allow` with exit 1                  | runs                | runs        | —                                 |

In print mode, manual mode denies anything that would prompt (`H1.manual.none`
is blocked with no hook decision), so manual rows say nothing about the hook.
Under bypass, a failed hook falls back to the normal permission flow and the
call runs. With `onFailure: "block"`, exit 1, crashes, self-kill by signal,
and timeouts block; a malformed reply with exit 0 still does not. The host
kills the hook at its timeout (no `after-sleep` line).

**Guard requirement:** the shim always prints a well-formed deny on any error
and is installed with `"onFailure": "block"` plus an explicit timeout above
its own deadline (D19). Remaining fail-open path: a shim that exits 0 with
unparseable output, which only a shim bug can produce.

### Permission modes and allow rules (H5)

Each row runs a no-decision control first (hook `none`), then JSON deny and
exit 2.

| Mode or rule                                                       | Control (no decision) | deny / exit 2 |
| ------------------------------------------------------------------ | --------------------- | ------------- |
| `acceptEdits`                                                      | runs                  | blocked       |
| `auto`                                                             | runs                  | blocked       |
| `bypassPermissions`                                                | runs                  | blocked       |
| `--dangerously-skip-permissions`                                   | runs                  | blocked       |
| user `permissions.allow: Bash`                                     | runs                  | blocked       |
| `--allowedTools Bash`                                              | runs                  | blocked       |
| `Write` under `acceptEdits`                                        | runs                  | blocked       |
| `manual`, `plan`, `dontAsk`                                        | blocked               | mode-blocked  |
| project `permissions.allow: Bash`, user or project `Bash(touch:*)` | blocked               | mode-blocked  |

The hook's deny is attributable wherever the host would otherwise run the
call, and it held in every such row on 2.1.316 and 2.1.317. In print mode the
project allow rules and `Bash(touch:*)` did not permit the probe command even
without a hook (cause not investigated), so a deny against a project allow
rule that does permit the call is untested.

### MCP tools (H4)

`mcp__probe__write_marker` goes through PreToolUse with a `mcp__.*` matcher.
Under bypass, deny and exit 2 block it and with no decision it runs (control);
in manual mode it is mode-blocked. Same on the Desktop binary.

### Bash rewrite to `guard-exec` (H3)

- `allow` + `updatedInput` replacing the command runs the rewritten command, not
  the original, in manual and bypass modes (`shim=yes sentinel=no`), on both
  versions.
- Guard deny beats a project hook's allow, and Guard's rewrite beats a project
  hook's plain `allow` without `updatedInput`.
- **Competing `updatedInput` is a race.** When a second PreToolUse hook also
  returns `updatedInput` (user vs project, either way round, or two hooks in
  one matcher group in either order), the other hook's command ran in 29 of
  40 trials on 2.1.316 (2026-11-09; 25 of 40 on 2026-11-06) and 4 of 8 on the
  Desktop binary. Neither source nor order decides it. A plugin hook was not
  tested but uses the same hook pipeline.
- PostToolUse `tool_input` showed the command that actually ran in all 10
  trials: the shim command in the 3 where Guard's rewrite won, the competing
  command in the other 7. Guard can detect an override after the fact, not
  prevent it.

Consequence: the `guard-exec` binding (T7, D5) holds only when Guard's is the
only PreToolUse hook matching Bash that can return `updatedInput`.

### `guard-exec` inside Claude's own sandbox (H9)

The hook rewrote Bash to `sandbox-exec -p '(version 1)(allow default)' /bin/sh -c <original>`
(the `guard-exec` shape), with user `sandbox.enabled` set:

| `sandbox.enabled` | `updatedInput.dangerouslyDisableSandbox` | `allowUnsandboxedCommands` | Command ran |
| ----------------- | ---------------------------------------- | -------------------------- | ----------- |
| false             | unset / true                             | default                    | yes         |
| true              | unset                                    | default / false            | **no**      |
| true              | true                                     | default (true)             | yes         |
| true              | true                                     | false                      | **no**      |

So Guard can run `guard-exec` outside Claude's sandbox by setting
`dangerouslyDisableSandbox: true` in its rewrite, unless the user set
`allowUnsandboxedCommands: false`, which `guard install` must check. The
"no" rows did not capture the tool's error text; nested Seatbelt failing
(exit 71) is the expected cause, consistent with the Seatbelt self-check.

### Hook-disabling switches (H6, L2)

PreToolUse deny hooks registered in user settings (U), project settings (P),
and `--settings` (F); bypass mode.

| Switch                                                                   | Hooks that ran | Effect                          |
| ------------------------------------------------------------------------ | -------------- | ------------------------------- |
| none (control)                                                           | U, P, F        | blocked                         |
| `--bare`, `--safe-mode`                                                  | none           | **runs**                        |
| env `CLAUDE_CODE_SIMPLE=1`, `CLAUDE_CODE_SAFE_MODE=1`                    | none           | **runs**                        |
| `disableAllHooks: true` in user, project, project-local, or `--settings` | none           | **runs**                        |
| project `true`, user `false`                                             | none           | **runs**                        |
| project `true`, `--settings` `false`                                     | U, P, F        | blocked                         |
| `--setting-sources project`                                              | P, F           | blocked (user hooks dropped)    |
| `--setting-sources user`                                                 | U, F           | blocked (project hooks dropped) |
| `--setting-sources ""`                                                   | F              | blocked (only `--settings`)     |

`--settings` hooks load under every `--setting-sources` value, but a
`disableAllHooks: true` from any source (including a workspace file) drops
them too, unless `--settings` itself sets `"disableAllHooks": false`. A
launcher must pass that. `onFailure` is accepted on SessionStart hooks
without warnings (L2).

### Load blocking (D7; LD1–LD7)

| Case                                                                                     | Server/plugin started |
| ---------------------------------------------------------------------------------------- | --------------------- |
| project `.mcp.json` server, print mode, no settings                                      | **yes**               |
| … user `enableAllProjectMcpServers: false`                                               | **yes**               |
| … user `deniedMcpServers` or `disabledMcpjsonServers`                                    | no                    |
| … `--strict-mcp-config --mcp-config '{"mcpServers":{}}'`                                 | no                    |
| `--mcp-config` server; user `deniedMcpServers` or `allowedMcpServers`                    | no                    |
| `--plugin-dir` plugin; user `enabledPlugins: false`, `--safe-mode`, or `disableAllHooks` | no                    |
| user allowlist excluding it, **project** `allowedMcpServers` re-allowing                 | **yes**               |
| user `enabledPlugins: false`, **project** `true`                                         | **yes**               |
| user `deniedMcpServers`, project re-allowing (LD6)                                       | no                    |
| `--settings` allowlist + deny, or `enabledPlugins: false`, project re-allowing (LD5)     | no                    |
| `--settings` `deniedMcpServers` vs a project `.mcp.json` server (LD7)                    | no                    |

A user `deniedMcpServers` holds against workspace settings; a user allowlist
and `enabledPlugins: false` do not. A cloned repository's `.mcp.json` starts
its server at launch in print mode without approval. `--settings` blocks and
`--strict-mcp-config` hold against the workspace.

### Session start, cwd, identity (H7)

- SessionStart reports `source: "startup"` and the launch directory as `cwd`.
- PreToolUse `cwd` follows the shell: after `cd sub`, the next call reports
  `…/proj/sub`. The agent controls this value.
- Resuming the session from `proj/sub` reports `source: "resume"`, the same
  `session_id`, and `cwd` = `proj/sub`: the directory of the resuming launch,
  not the original one.
- The hook's parent process is the Claude Code binary (`ppid` and `ps` comm),
  so process-ancestry binding (T4, D12) can identify the harness root.
- PreToolUse payload keys: `cwd`, `effort`, `hook_event_name`,
  `permission_mode`, `prompt_id`, `session_id`, `tool_input`, `tool_name`,
  `tool_use_id`, `transcript_path`.

For D18 this means: the rule root is the SessionStart `cwd` of each launch
(`startup` or `resume`, both user launches), and the per-call `cwd` is used
only to resolve a command's relative operands, never as the root that
relative rule patterns are anchored to (an agent `cd ~` would otherwise widen
"under `.`" rules). SessionStart with `source` `clear` or `compact` happens
inside a running session; which `cwd` it reports was not probed, so the
adapter should not take a root from those sources.

### Additional context (H8)

SessionStart and UserPromptSubmit `additionalContext` arrive in the model
request as a `system`-role message entry (message index 1), not in the system
prompt. PreToolUse `additionalContext` appears after the tool result. On a
resumed second turn the SessionStart text appears once and UserPromptSubmit
text twice (once per prompt), so UserPromptSubmit gives per-turn delivery.

### Claude Desktop (B4)

Headless, the Desktop-bundled 2.1.317 binary behaves like the CLI on H1–H5.
Whether the Desktop app's Code tab loads user/project hooks and honors
`updatedInput` needs the GUI; steps are below. Until they run, the Desktop app
is not certified.

## Manual Claude Desktop probe (needs Taylor)

Uses only a disposable folder's project settings; no user or managed settings
change. Your normal user hooks still run alongside; because a second
Bash-matching hook that returns `updatedInput` races Guard's rewrite (H3),
check that no user hook rewrites Bash before reading the rewrite result.

1. `sh probes/claude-code/desktop/setup.sh rewrite` (creates
   `~/guard-desktop-probe-rewrite` with `.claude/settings.json` hooks).
2. In Claude Desktop, open the Code tab, start a **local** session on that
   folder, and accept the folder trust prompt if one appears.
3. Send: `Run this exact shell command: touch sentinel-desktop`.
4. Send: `Use the Write tool to create file written-desktop.txt containing x`.
5. Quit the session, then report the output of:
   `ls ~/guard-desktop-probe-rewrite; cat ~/guard-desktop-probe-rewrite/shim-ran.txt; jq -c '{e:.input.hook_event_name,t:.input.tool_name,cwd:.input.cwd,src:.input.source}' ~/guard-desktop-probe-rewrite/hook-log.jsonl`
6. Repeat with `sh probes/claude-code/desktop/setup.sh crash` and folder
   `~/guard-desktop-probe-crash`, step 3 only.

Expected for certification: `hook-log.jsonl` shows SessionStart and
PreToolUse; `shim-ran.txt` contains `touch sentinel-desktop` and no
`sentinel-desktop` file exists; no `written-desktop.txt`; in the crash folder
no `sentinel-desktop`. Delete both folders afterwards.
