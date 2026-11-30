#!/bin/sh
# Smoke check: one scripted Bash call through the fake API with an allow hook.
. "$(dirname "$0")/lib.sh"
probe_init smoke
user_settings "$(jq -cn --argjson h "$(hook_json U allow)" '{hooks:{PreToolUse:[{matcher:"Bash",hooks:[$h]}]}}')"
start_fake_api "$(jq -cn --arg p "$W/proj/sentinel" '{conversations:[{match:"PROBE",steps:[{tool_uses:[{name:"Bash",input:{command:("touch "+$p),description:"t"}}]},{text:"done"}]}]}')"
cc_run -p "PROBE smoke" --output-format json
stop_fake_api
ls "$W/proj"
head -c 1500 "$W/log/stdout.txt"; echo
cat "$W/log/exit.txt" 2>/dev/null || true
tail -5 "$W/log/stderr.txt"
wc -l "$W/log/requests.jsonl" "$W/log/hooks.jsonl" || true
