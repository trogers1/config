#!/bin/sh
# Prompt-content delivery and session identity for the Codex adapter.
#
#   C1 SessionStart additionalContext: where does it land in the model request?
#   C2 UserPromptSubmit additionalContext (per-turn delivery).
#   C3 SessionStart payload: cwd (D18 session root), session id, source; and
#      the PreToolUse payload after the model runs `cd` in the shell.
#
# Usage: sh 60-context-and-session.sh
set -eu
here=$(dirname -- "$0")

placement() { # print where GUARD_PROBE_CONTEXT appears in the first model request
  jq -r '.input[]? | select((.content|tostring)|test("GUARD_PROBE_CONTEXT")) |
    "         found in \(.type) role=\(.role // "-"): \((.content|tostring)[0:160])"' \
    "$PROBE_FAKE_LOG/requests.jsonl" | head -3
  jq -r 'select((.instructions // "")|test("GUARD_PROBE_CONTEXT")) | "         found in instructions"' "$PROBE_FAKE_LOG/requests.jsonl" 2>/dev/null | head -1 || true
}

for event in SessionStart UserPromptSubmit; do
  (
    . "$here/lib.sh" >/dev/null
    write_hook "$event" '.*' context
    scenario CTX '[{"text":"done"}]'
    run_turn CTX -s workspace-write -c approval_policy=never
    n=$(grep -c GUARD_PROBE_CONTEXT "$PROBE_FAKE_LOG/requests.jsonl" || true)
    echo "OBSERVED C-$event additionalContext: requests containing it=$n hooks=$(hook_count)"
    placement
  )
done

(
  . "$here/lib.sh" >/dev/null
  write_hook SessionStart '.*' noop
  write_hook PreToolUse '.*' noop
  mkdir -p "$PROBE_WS/sub"
  scenario CWD '[{"calls":[{"name":"exec_command","arguments":{"cmd":"cd sub && pwd"}}]},{"calls":[{"name":"exec_command","arguments":{"cmd":"pwd","workdir":"sub"}}]},{"text":"done"}]'
  run_turn CWD -s workspace-write -c approval_policy=never
  jq -c '.payload | {hook_event_name, cwd, session_id: (.session_id|tostring|.[0:8]), source, model, tool_input}' "$PROBE_LOG" |
    sed "s#$PROBE_ROOT#<probe>#g" | sed 's/^/OBSERVED C3 /'
)
