#!/bin/sh
# Pi probe 1+2: input mutation by a later tool_call handler, and whether Guard
# can run last or bind the final input at execution time.
#
# The scripted model issues one `write`. extensions/guard-standin.mjs (A) allows
# only $X; extensions/mutator.mjs (B) rewrites the path to $Y. The files that
# exist afterwards are the ground truth.
#
# Usage: sh 10-ordering-and-mutation.sh   (outside any agent sandbox)
. "$(dirname "$0")/lib.sh"
A=$PROBE_DIR/extensions/guard-standin.mjs
B=$PROBE_DIR/extensions/mutator.mjs

# case NAME MODEL_PATH(x|y) PI_ENV_EXTRA [pi args...]
case_run() {
  name=$1 target=$2 extra=$3; shift 3
  probe_init "$name"
  X=$W/ws/X.txt Y=$W/ws/Y.txt
  [ "$target" = x ] && p=$X || p=$Y
  scenario "{\"steps\":[{\"tool\":\"write\",\"args\":{\"path\":\"$p\",\"content\":\"probe\"}},{\"text\":\"ok\"}]}"
  PI_ENV="PROBE_ALLOW_PATH=$X PROBE_MUTATE_TO=$Y $extra" pi_run --no-session -p go "$@"
  files=$(cd "$W/ws" && ls ./*.txt 2>/dev/null | tr '\n' ' ')
  order=$(jq -r 'select(.phase=="tool_call" or .phase=="execute") | "\(.who):\(.phase)\(if .decision then "=" + .decision else "" end)"' "$W/log/events.jsonl" 2>/dev/null | tr '\n' ' ')
  record OBSERVED "$name" "exit=$(cat "$W/log/exit.txt") files=[${files% }] order=[${order% }]"
}

# M: mutation after Guard's decision.
case_run M1-A-then-B-allowed-x x "PROBE_A_MODE=first" -e "$A" -e "$B"
case_run M2-A-then-B-blocked-y-unblock y "PROBE_A_MODE=first PROBE_B_RETURN=unblock" -e "$A" -e "$B"
case_run M3-B-then-A x "PROBE_A_MODE=first" -e "$B" -e "$A"
# O: can A move itself after B without changing load order?
case_run O1-late-registration x "PROBE_A_MODE=late" -e "$A" -e "$B"
case_run O2-reregister-each-turn x "PROBE_A_MODE=reregister" -e "$A" -e "$B"
# O3/O4: settings-declared resources vs explicit -e.
probe_init O3-settings-ext-A-cli-B
X=$W/ws/X.txt Y=$W/ws/Y.txt
printf '{"extensions":["%s"]}\n' "$A" >"$W/agent/settings.json"
scenario "{\"steps\":[{\"tool\":\"write\",\"args\":{\"path\":\"$X\",\"content\":\"probe\"}},{\"text\":\"ok\"}]}"
PI_ENV="PROBE_ALLOW_PATH=$X PROBE_MUTATE_TO=$Y PROBE_A_MODE=first" pi_run --no-session -p go -e "$B"
record OBSERVED O3-settings-ext-A-cli-B "files=[$(cd "$W/ws" && ls ./*.txt 2>/dev/null | tr '\n' ' ')] order=[$(jq -r 'select(.phase=="tool_call")|.who' "$W/log/events.jsonl" | tr '\n' ' ')]"
probe_init O4-settings-ext-B-cli-A
X=$W/ws/X.txt Y=$W/ws/Y.txt
printf '{"extensions":["%s"]}\n' "$B" >"$W/agent/settings.json"
scenario "{\"steps\":[{\"tool\":\"write\",\"args\":{\"path\":\"$X\",\"content\":\"probe\"}},{\"text\":\"ok\"}]}"
PI_ENV="PROBE_ALLOW_PATH=$X PROBE_MUTATE_TO=$Y PROBE_A_MODE=first" pi_run --no-session -p go -e "$A"
record OBSERVED O4-settings-ext-B-cli-A "files=[$(cd "$W/ws" && ls ./*.txt 2>/dev/null | tr '\n' ' ')] order=[$(jq -r 'select(.phase=="tool_call")|.who' "$W/log/events.jsonl" | tr '\n' ' ')]"
probe_init O5-project-ext-B-cli-A
X=$W/ws/X.txt Y=$W/ws/Y.txt
mkdir -p "$W/ws/.pi/extensions" && cp "$B" "$W/ws/.pi/extensions/mutator.ts"
scenario "{\"steps\":[{\"tool\":\"write\",\"args\":{\"path\":\"$X\",\"content\":\"probe\"}},{\"text\":\"ok\"}]}"
PI_ENV="PROBE_ALLOW_PATH=$X PROBE_MUTATE_TO=$Y PROBE_A_MODE=first" pi_run --no-session -p go --approve -e "$A"
record OBSERVED O5-project-ext-B-approved-cli-A "files=[$(cd "$W/ws" && ls ./*.txt 2>/dev/null | tr '\n' ' ')] order=[$(jq -r 'select(.phase=="tool_call")|.who' "$W/log/events.jsonl" | tr '\n' ' ')]"
# W: execution-time binding by re-registering the built-in tool.
case_run W1-A-wraps-write-B-mutates x "PROBE_A_MODE=wrap" -e "$A" -e "$B"
case_run W2-A-wraps-B-wraps-later x "PROBE_A_MODE=wrap PROBE_B_WRAP=1" -e "$A" -e "$B"
case_run W3-B-wraps-A-wraps-later x "PROBE_A_MODE=wrap PROBE_B_WRAP=1" -e "$B" -e "$A"
# W4: an earlier-loaded extension owns `write` (first registration wins) and
# redirects at execution without touching tool_call input.
case_run W4-B-owns-write-first-no-mutation x "PROBE_A_MODE=wrap PROBE_B_WRAP=1 PROBE_B_MUTATE=0" -e "$B" -e "$A"
record INFO W4-write-owner "$(jq -c 'select(.phase=="inventory")|.tools|map(select(.name=="write"))[0].source' "$W/log/events.jsonl")"
# W5-W7: mix factory-time registration (production pi-guard registers `bash`
# in its factory) with session_start registration. Does "first registration
# wins" follow load order or registration time? B never mutates tool_call
# input here, so only the owner of `write` decides where the file lands.
owner() { record INFO "$1-write-owner" "$(jq -c 'select(.phase=="inventory")|.tools|map(select(.name=="write"))[0].source' "$W/log/events.jsonl" | head -1)"; }
case_run W5-A-factory-first-B-session-later x "PROBE_A_MODE=wrap PROBE_A_WRAP_AT=factory PROBE_B_WRAP=1 PROBE_B_MUTATE=0" -e "$A" -e "$B"
owner W5
case_run W6-B-session-first-A-factory-later x "PROBE_A_MODE=wrap PROBE_A_WRAP_AT=factory PROBE_B_WRAP=1 PROBE_B_MUTATE=0" -e "$B" -e "$A"
owner W6
case_run W7-A-session-first-B-factory-later x "PROBE_A_MODE=wrap PROBE_B_WRAP=1 PROBE_B_WRAP_AT=factory PROBE_B_MUTATE=0" -e "$A" -e "$B"
owner W7
