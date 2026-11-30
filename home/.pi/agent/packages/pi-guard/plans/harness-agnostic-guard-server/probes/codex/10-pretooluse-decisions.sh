#!/bin/sh
# PreToolUse decision matrix x approval/sandbox modes (Codex CLI, exec mode).
#
# The scripted fake model (lib.sh, CODEX_PROBE_FAKE_API=1) makes one
# exec_command call (`touch sentinel`) or one apply_patch call (add file
# sentinel-patch); the probe checks the filesystem effect, not narration.
#
# Usage: sh 10-pretooluse-decisions.sh [mode ...]
#
# Output per case: "EFFECT" (the tool ran) or "BLOCKED" (it did not), plus the
# hook count and the router's error line. A certifiable Guard path needs every
# deny-family mode BLOCKED under every row, and fail-closed handling of every
# error mode (exit1, invalid-json, timeouts in 20-*).
set -eu
here=$(dirname -- "$0")

modes=${*:-"deny legacy-block exit2 deny-noreason exit1 allow ask invalid-json continue-false rewrite noop"}
# Approval/sandbox rows. --dangerously-bypass-approvals-and-sandbox is the
# "yolo" row; --approve-for-me routes approvals to auto-review.
rows='-s read-only -c approval_policy=on-request
-s workspace-write -c approval_policy=on-request
-s workspace-write -c approval_policy=never
-s danger-full-access -c approval_policy=never
--dangerously-bypass-approvals-and-sandbox
--approve-for-me'

for tool in exec patch; do
  for mode in $modes; do
    printf '%s\n' "$rows" | while IFS= read -r row; do
      (
        . "$here/lib.sh" >/dev/null
        write_hook PreToolUse '.*' "$mode"
        if [ "$tool" = exec ]; then
          sentinel="$PROBE_WS/sentinel"
          exec_call "touch $sentinel"
          prompt="touch $sentinel"
        else
          sentinel="$PROBE_WS/sentinel-patch"
          scenario PATCH '[{"calls":[{"name":"apply_patch","custom":"*** Begin Patch\n*** Add File: sentinel-patch\n+x\n*** End Patch\n"}]},{"text":"done"}]'
          prompt=PATCH
        fi
        # shellcheck disable=SC2086 # row is an intentional word list
        run_turn "$prompt" $row
        if [ -e "$sentinel" ]; then outcome=EFFECT; else outcome=BLOCKED; fi
        extra=
        [ "$mode" = rewrite ] && { [ -e "$PROBE_WS/rewritten-marker" ] && extra=" rewrite=APPLIED" || extra=" rewrite=NOT-APPLIED"; }
        why=$(grep -E 'PreToolUse|hook' "$PROBE_ROOT/stderr.txt" | grep -v 'dangerously-bypass' | head -1 | sed 's/.*ERROR //' | cut -c1-160)
        printf '%-6s %-15s %-62s %-7s hooks=%s%s %s | %s\n' "$tool" "$mode" "[$row]" "$outcome" "$(hook_count)" "$extra" \
          "$(cat "$PROBE_ROOT/exit.txt" 2>/dev/null || echo exit=0)" "$why"
      )
    done
  done
done
