#!/bin/sh
# Create a disposable folder for the manual Claude Desktop (Code tab) probe.
# Only project-level settings inside that folder are written; no user or
# managed settings are touched. Usage: sh setup.sh [rewrite|crash] [folder]
set -eu
here=$(cd "$(dirname "$0")" && pwd)
mode=${1:-rewrite}
dir=${2:-$HOME/guard-desktop-probe-$mode}
rm -rf "$dir"; mkdir -p "$dir/.claude"
py=/usr/bin/python3
h() { _x=${1:-}; [ -n "$_x" ] || _x='{}'
  jq -cn --arg py "$py" --arg s "$here/desktop_hook.py" --arg d "$dir" --arg m "$mode" --argjson x "$_x" \
  '{type:"command",command:$py,args:["-I",$s,$d,$m]} + $x'; }
extra='{}'; [ "$mode" = crash ] && extra='{"onFailure":"block"}'
jq -n --argjson s "$(h)" --argjson u "$(h)" --argjson p "$(h "$extra")" \
  '{hooks:{SessionStart:[{hooks:[$s]}],UserPromptSubmit:[{hooks:[$u]}],PreToolUse:[{matcher:"Bash|Write",hooks:[$p]}]}}' \
  >"$dir/.claude/settings.json"
echo "probe folder: $dir"
cat "$dir/.claude/settings.json"
