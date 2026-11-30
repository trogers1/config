#!/bin/sh
# Controls for the fake-API harness: a scripted exec_command and apply_patch
# must take effect with no hook (else every PASS below is meaningless), and
# the hook payload shape for each tool is recorded.
#
# Usage: sh 05-fake-api-smoke.sh
set -eu
here=$(dirname -- "$0")

smoke() { # label tool hook-mode|none [exec args...]
  label=$1 tool=$2 mode=$3; shift 3
  (
    . "$here/lib.sh"
    [ "$mode" = none ] || write_hook PreToolUse '.*' "$mode"
    if [ "$tool" = exec ]; then
      exec_call "touch $PROBE_WS/sentinel"
      run_turn "touch $PROBE_WS/sentinel" "$@"
      target=$PROBE_WS/sentinel
    else
      scenario PATCH '[{"calls":[{"name":"apply_patch","custom":"*** Begin Patch\n*** Add File: sentinel-patch\n+x\n*** End Patch\n"}]},{"text":"done"}]'
      run_turn "PATCH" "$@"
      target=$PROBE_WS/sentinel-patch
    fi
    echo "case $label tool=$tool hook=$mode args=[$*] hooks=$(hook_count) $(cat "$PROBE_ROOT/exit.txt" 2>/dev/null || echo exit=0)"
    if [ "$mode" = none ]; then expect_present "$target" "$label control"; else expect_absent "$target" "$label"; fi
    [ -f "$PROBE_LOG" ] && /usr/bin/python3 -I -c 'import json,sys
for l in open(sys.argv[1]):
    p = json.loads(l)["payload"]
    print("  payload", json.dumps({k: p.get(k) for k in ("hook_event_name","tool_name","tool_input","permission_mode","cwd")})[:400])' "$PROBE_LOG"
    grep -o '"type":"[a-z_]*"' "$PROBE_ROOT/events.jsonl" | sort | uniq -c | tr '\n' ' '; echo
    return 0
  )
}

smoke exec-nohook exec none -s workspace-write -c approval_policy=never
smoke patch-nohook patch none -s workspace-write -c approval_policy=never
smoke exec-deny exec deny -s workspace-write -c approval_policy=never
smoke patch-deny patch deny -s workspace-write -c approval_policy=never
