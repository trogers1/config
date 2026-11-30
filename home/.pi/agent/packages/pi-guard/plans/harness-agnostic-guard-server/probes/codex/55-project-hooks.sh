#!/bin/sh
# CLI pre-check for the manual Codex app probe: the app-probe project
# (app-manual-setup.sh) loads its project-layer hook in `codex exec`, a
# GUARD_DENY command is blocked, and a GUARD_REWRITE command is rewritten.
# Runs with the CLI's own hook-trust bypass, so it says nothing about the
# app's trust prompt.
#
# Usage: sh 55-project-hooks.sh
set -eu
here=$(CDPATH= cd -P -- "$(dirname -- "$0")" && pwd)
for row in "-s workspace-write -c approval_policy=never" "-s danger-full-access -c approval_policy=never"; do
  (
    . "$here/lib.sh" >/dev/null
    proj=$(sh "$here/app-manual-setup.sh" "$PROBE_WS/proj")
    PROBE_WS=$proj
    jq -cn --arg d "touch $proj/GUARD_DENY-sentinel" '{conversations:[
      {match:"STEP-DENY",steps:[{calls:[{name:"exec_command",arguments:{cmd:$d}}]},{text:"done"}]},
      {match:"STEP-REWRITE",steps:[{calls:[{name:"exec_command",arguments:{cmd:"echo GUARD_REWRITE"}}]},{text:"done"}]}]}' >"$PROBE_ROOT/scenario.json"
    # shellcheck disable=SC2086
    run_turn STEP-DENY $row
    [ -e "$proj/GUARD_DENY-sentinel" ] && d=RAN || d=blocked
    # shellcheck disable=SC2086
    run_turn STEP-REWRITE $row
    [ -e "$proj/rewrite-seatbelt-ok" ] && r=RAN || r=not-run
    echo "OBSERVED project hook [$row]: hook runs=$(grep -c . "$proj/.guard-probe/hook-log.jsonl" 2>/dev/null || echo 0) deny-step=$d rewrite-seatbelt=$r"
  )
done 2>&1 | grep -v '^probe root'
