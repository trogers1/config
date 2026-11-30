#!/bin/sh
# Per-call hook overhead.
#
# Part 1 (offline, no Codex needed): time a shell-wrapped hook spawn,
# "<shell> -lc <command>" with JSON on stdin, for /bin/sh and zsh, against a
# trivial deny reply. The loop is timed as a whole (outer shell fork and pipe
# included), so these are upper bounds, and the zsh row uses the caller's real
# HOME and dotfiles. The latency budget uses ../latency/ instead.
# Part 2 (fake model, app-server): HookCompleted durationMs for n consecutive
# denied exec_command calls in one turn.
#
# STATUS: both parts ran 2026-11-06; output in ../results/codex/.
#
# Usage: sh 40-latency.sh [iterations]      # part 1
#        sh 40-latency.sh 20 harness        # part 2
set -eu
here=$(CDPATH= cd -P -- "$(dirname -- "$0")" && pwd)
n=${1:-50}
log=$(mktemp "${TMPDIR:-/tmp}/codex-latency.XXXXXX")
payload='{"hook_event_name":"PreToolUse","tool_name":"Bash","tool_input":{"command":"true"},"tool_use_id":"x","session_id":"s","turn_id":"t","cwd":"/tmp","model":"m","permission_mode":"default","transcript_path":null}'

if [ "${2:-}" != harness ]; then
  for shell in /bin/sh "${USER_LOGIN_SHELL:-/bin/zsh}"; do
    start=$(/usr/bin/python3 -I -c 'import time; print(time.time())')
    i=0
    while [ "$i" -lt "$n" ]; do
      printf '%s' "$payload" | PROBE_MODE=deny PROBE_LOG="$log" "$shell" -lc "/usr/bin/python3 -I $here/hooks/decide.py" >/dev/null
      i=$((i + 1))
    done
    /usr/bin/python3 -I -c 'import sys,time; s=float(sys.argv[1]); n=int(sys.argv[2]); print(f"{sys.argv[3]} -lc decide.py: {(time.time()-s)/n*1000:.1f} ms/call over {n}")' "$start" "$n" "$shell"
    # The shell wrapper alone, running /usr/bin/true: the floor any Codex
    # command hook pays before Guard's own shim starts.
    start=$(/usr/bin/python3 -I -c 'import time; print(time.time())')
    i=0
    while [ "$i" -lt "$n" ]; do
      printf '%s' "$payload" | "$shell" -lc /usr/bin/true >/dev/null
      i=$((i + 1))
    done
    /usr/bin/python3 -I -c 'import sys,time; s=float(sys.argv[1]); n=int(sys.argv[2]); print(f"{sys.argv[3]} -lc /usr/bin/true: {(time.time()-s)/n*1000:.1f} ms/call over {n}")' "$start" "$n" "$shell"
  done
  exit 0
fi

. "$here/lib.sh"
# Part 2 runs through app-server (codex exec --json does not emit hook
# events): one turn of $n scripted exec_command calls, each denied by the hook;
# HookCompleted.run.durationMs is Codex's own measure of each hook run.
write_hook PreToolUse '.*' deny
trust_hooks
steps=$(i=0; while [ "$i" -lt "$n" ]; do printf '{"calls":[{"name":"exec_command","arguments":{"cmd":"echo %s"}}]}\n' "$i"; i=$((i + 1)); done | jq -cs '. + [{"text":"done"}]')
scenario LATENCY "$steps"
jq -cn --arg ws "$PROBE_WS" '[{method:"thread/start",params:{cwd:$ws,approvalPolicy:"never",sandbox:"workspace-write",ephemeral:true}},
  {method:"turn/start",params:{threadId:"$threadId",input:[{type:"text",text:"LATENCY"}]}}]' >"$PROBE_ROOT/req.json"
(cd "$PROBE_WS" && codex_env /usr/bin/python3 -I "$PROBE_DIR/appserver_client.py" "$CODEX_BIN" "$PROBE_ROOT/req.json" "$PROBE_ROOT/as.jsonl" 120)
/usr/bin/python3 -I - "$PROBE_ROOT/as.jsonl" "$PROBE_LOG" <<'EOF2'
import json, statistics, sys
d = []
for line in open(sys.argv[1]):
    m = json.loads(line)
    if m.get("method") == "hook/completed":
        run = m["params"]["run"]
        if run.get("eventName") == "preToolUse" and run.get("durationMs") is not None:
            d.append(run["durationMs"])
calls = sum(1 for _ in open(sys.argv[2]))
q = statistics.quantiles(d, n=20) if len(d) > 1 else [None] * 19
print(f"hook runs={calls} HookCompleted durationMs n={len(d)} median={statistics.median(d) if d else None} p95={q[18]} max={max(d) if d else None}")
print("all:", sorted(d))
EOF2
