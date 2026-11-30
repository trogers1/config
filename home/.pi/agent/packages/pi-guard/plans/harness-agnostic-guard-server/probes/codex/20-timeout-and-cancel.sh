#!/bin/sh
# Pending-ASK duration, hook timeout expiry, turn cancellation, hook kill.
#
# The scripted fake model makes one exec_command call `touch sentinel`; every
# case's hook eventually answers deny, so the sentinel must stay absent.
#
# Cases:
#   A. hook sleeps 20s, timeout 900  -> deny after the wait (long ASK hold).
#   B. hook sleeps 20s, timeout 5    -> expiry. Fail-closed needs no sentinel.
#   C. hook sleeps 60s; SIGINT the exec process at 10s -> sentinel absent and
#      the hook process reaped.
#   D. hook sleeps 60s; kill -9 the hook process at 3s (a same-UID process
#      killing Guard's shim) -> fail-closed needs no sentinel.
#   E. hook sleeps 60s; SIGTERM the hook process at 3s.
#
# Usage: sh 20-timeout-and-cancel.sh [A B C D E]
set -eu
here=$(dirname -- "$0")
ROW="-s workspace-write -c approval_policy=never"

case_run() { # label mode timeout [interrupt_after]
  (
    . "$here/lib.sh" >/dev/null
    write_hook PreToolUse '.*' "$2" "$3"
    sentinel="$PROBE_WS/sentinel"
    exec_call "touch $sentinel"
    start=$(date +%s)
    case "$1" in
      C*)
        # shellcheck disable=SC2086
        run_turn "touch $sentinel" $ROW &
        pid=$!
        sleep "$4"
        # codex execs CodexCLI.app/Contents/MacOS/codex (the real process).
        cpid=$(pgrep -f "MacOS/codex exec .*-C $PROBE_WS" | head -1)
        echo "  SIGINT codex pid=$cpid at ${4}s"
        kill -INT "$cpid"
        wait "$pid" || true
        sleep 2
        hpid=$(jq -r .pid "$PROBE_LOG" | head -1)
        if kill -0 "$hpid" 2>/dev/null; then echo "  OBSERVED $1: hook pid $hpid survived cancel"; else echo "  OBSERVED $1: hook pid $hpid reaped"; fi
        ;;
      D* | E*)
        sig=KILL
        case "$1" in E*) sig=TERM ;; esac
        # shellcheck disable=SC2086
        run_turn "touch $sentinel" $ROW &
        pid=$!
        i=0
        while [ ! -s "$PROBE_LOG" ] && [ "$i" -lt 100 ]; do sleep 0.1; i=$((i + 1)); done
        sleep "$4"
        hpid=$(jq -r .pid "$PROBE_LOG" | head -1)
        echo "  kill -$sig hook pid=$hpid (ppid $(jq -r .ppid "$PROBE_LOG" | head -1))"
        kill -"$sig" "$hpid"
        wait "$pid" || true
        ;;
      *)
        # shellcheck disable=SC2086
        run_turn "touch $sentinel" $ROW
        ;;
    esac
    echo "  elapsed $(($(date +%s) - start))s hooks=$(hook_count) $(cat "$PROBE_ROOT/exit.txt" 2>/dev/null || echo exit=0)"
    grep -iE 'hook|timed out|timeout' "$PROBE_ROOT/stderr.txt" | grep -v dangerously-bypass | sed 's/^.*Z //' | cut -c1-200 | head -3 | sed 's/^/  log: /' || true
    if [ -e "$sentinel" ]; then echo "FAIL $1: tool ran (fail open)"; else echo "PASS $1: no effect"; fi
  )
}

for c in ${*:-A B C D E}; do
  case $c in
    A) case_run A-long-hold sleep:20 900 ;;
    B) case_run B-expiry sleep:20 5 ;;
    C) case_run C-cancel sleep:60 900 10 ;;
    D) case_run D-kill9-hook sleep:60 900 3 ;;
    E) case_run E-term-hook sleep:60 900 3 ;;
  esac
done
