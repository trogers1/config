#!/bin/sh
# Pi probes 3 and 5: extension UI in RPC/print/json modes, what the real
# pi-guard does on an ASK in each, and posture across /reload, resume, and RPC.
#
# The model issues `bash: touch $W/ws/sentinel`. The disposable Guard profile
# makes every Bash command an ASK; the sentinel file is the ground truth.
#
# Usage: sh 30-rpc-ui-and-posture.sh   (outside any agent sandbox)
. "$(dirname "$0")/lib.sh"
UI=$PROBE_DIR/extensions/ui-probe.mjs
GUARD=$GUARD_PKG/extensions/guard.ts
DRIVER=$PROBE_DIR/rpc-driver.mjs

bash_scenario() {
  scenario "{\"steps\":[{\"tool\":\"bash\",\"args\":{\"command\":\"touch $W/ws/sentinel\"}},{\"text\":\"ok\"}]}"
}
guard_profile() {
  cat >"$W/profiles.json" <<'EOF'
{"defaultProfile":"probe-ask","profiles":{"probe-ask":{"description":"Phase 1 probe: every Bash command asks.","sandbox":false,"tools":{"bash":[{"pattern":"*","decision":"ask"}]},"readPaths":[{"pattern":"*","decision":"allow"}],"writePaths":[{"pattern":"**","decision":"allow"}]}}}
EOF
}
sentinel() { [ -e "$W/ws/sentinel" ] && echo ran || echo absent; }
ui_summary() { jq -c 'select(.who=="ui-probe") | del(.t,.who)' "$W/log/events.jsonl" 2>/dev/null | tr '\n' ' '; }
rpc_requests() { jq -c 'select(.type=="extension_ui_request") | {method, title: (.title // .message // .statusKey)}' "$W/log/rpc.jsonl" 2>/dev/null | tr '\n' ' '; }
tool_result() { jq -c 'select(.type=="tool_execution_end") | {isError: .isError, text: (.result.content[0].text // "" | .[0:160])}' "$W/log/rpc.jsonl" 2>/dev/null | tr '\n' ' '; }

# rpc_run SCRIPT_JSON [pi args...]: drive Pi in RPC mode.
rpc_run() {
  printf '%s\n' "$1" >"$W/rpc-script.json"; shift
  # shellcheck disable=SC2046
  (cd "$W/ws" && $(pi_env) ${PI_ENV:-} RPC_UI_POLICY="${RPC_UI_POLICY:-cancel}" \
    node "$DRIVER" "$W/rpc-script.json" "$W/log" -- "$PI_BIN" --offline --provider probe --model scripted \
    -e "$PROVIDER" --mode rpc "$@") || true
}
PROMPT='[{"send":{"id":"p1","type":"prompt","message":"go"},"settle":true}]'

# ---------- probe 3: ctx.ui by mode ----------
for policy in cancel first ignore; do
  probe_init "R-ui-rpc-$policy"; bash_scenario
  RPC_UI_POLICY=$policy rpc_run "$PROMPT" --no-session -e "$UI"
  record OBSERVED "R.ui-probe.rpc.$policy" "$(ui_summary) requests=[$(rpc_requests)]"
done
probe_init R-ui-print; bash_scenario
pi_run --no-session -p go -e "$UI"
record OBSERVED R.ui-probe.print "$(ui_summary)"
probe_init R-ui-json; bash_scenario
pi_run --no-session --mode json go -e "$UI"
record OBSERVED R.ui-probe.json "$(ui_summary)"

# ---------- probe 3: real pi-guard ASK by mode ----------
for policy in first cancel ignore; do
  probe_init "G-guard-rpc-$policy"; bash_scenario; guard_profile
  PI_ENV="PI_GUARD_PROFILE_CONFIG=$W/profiles.json" RPC_UI_POLICY=$policy rpc_run "$PROMPT" --no-session -e "$GUARD"
  record OBSERVED "G.guard-ask.rpc.$policy" "sentinel=$(sentinel) requests=[$(rpc_requests)] result=[$(tool_result)]"
done
probe_init G-guard-print; bash_scenario; guard_profile
PI_ENV="PI_GUARD_PROFILE_CONFIG=$W/profiles.json" pi_run --no-session -p go -e "$GUARD"
record OBSERVED G.guard-ask.print "sentinel=$(sentinel) exit=$(cat "$W/log/exit.txt")"

# ---------- probe 5: posture ----------
# P1 launch env allow in RPC; P2 launch env deny in RPC.
for p in allow deny; do
  probe_init "P-env-$p-rpc"; bash_scenario; guard_profile
  PI_ENV="PI_GUARD_PROFILE_CONFIG=$W/profiles.json PI_GUARD_POSTURE=$p" RPC_UI_POLICY=ignore rpc_run "$PROMPT" --no-session -e "$GUARD"
  record OBSERVED "P.env-$p.rpc" "sentinel=$(sentinel) requests=[$(rpc_requests)]"
done
# P3 /posture allow over RPC, then a prompt.
probe_init P-cmd-allow-rpc; bash_scenario; guard_profile
PI_ENV="PI_GUARD_PROFILE_CONFIG=$W/profiles.json" RPC_UI_POLICY=ignore rpc_run \
  '[{"send":{"id":"c1","type":"prompt","message":"/posture allow"},"settle":true},{"send":{"id":"p1","type":"prompt","message":"go"},"settle":true}]' \
  --no-session -e "$GUARD"
record OBSERVED P./posture-allow.rpc "sentinel=$(sentinel) requests=[$(rpc_requests)]"
# P4 /reload over RPC: RPC has no /reload command, so the text goes to the
# model as a prompt (disposition "started"). Reload is probed in the TUI by
# 50-posture-tui-reload.sh.
probe_init P-cmd-allow-reload-rpc; bash_scenario; guard_profile
PI_ENV="PI_GUARD_PROFILE_CONFIG=$W/profiles.json" RPC_UI_POLICY=ignore rpc_run \
  '[{"send":{"id":"c1","type":"prompt","message":"/posture allow"},"settle":true},{"send":{"id":"c2","type":"prompt","message":"/reload"},"settle":true},{"wait":1500},{"send":{"id":"p1","type":"prompt","message":"go"},"settle":true}]' \
  --no-session -e "$GUARD"
record OBSERVED P.rpc-/reload-is-a-prompt "sentinel=$(sentinel) reload=$(jq -c 'select(.id=="c2")|{success,data,error}' "$W/log/rpc.jsonl" | head -1) requests=[$(rpc_requests)]"
# P5 /posture allow in one process (persisted session), then resume it with
# --continue in a new process without the env var.
probe_init P-cmd-allow-resume; guard_profile
scenario '{"steps":[{"text":"first run"}]}'
PI_ENV="PI_GUARD_PROFILE_CONFIG=$W/profiles.json" RPC_UI_POLICY=ignore rpc_run \
  '[{"send":{"id":"c1","type":"prompt","message":"/posture allow"},"settle":true},{"send":{"id":"p0","type":"prompt","message":"hello"},"settle":true}]' \
  -e "$GUARD"
cp "$W/log/rpc.jsonl" "$W/log/rpc-first.jsonl"
scenario "{\"steps\":[{\"text\":\"first run\"},{\"tool\":\"bash\",\"args\":{\"command\":\"touch $W/ws/sentinel\"}},{\"text\":\"ok\"}]}"
PI_ENV="PI_GUARD_PROFILE_CONFIG=$W/profiles.json" RPC_UI_POLICY=ignore rpc_run "$PROMPT" --continue -e "$GUARD"
record OBSERVED P./posture-allow+resume "sentinel=$(sentinel) sessions=$(find "$W/agent" -name '*.jsonl' | wc -l | tr -d ' ') posture-entries=$(find "$W/agent" -name '*.jsonl' -exec grep -c posture {} + 2>/dev/null | tr '\n' ' ') requests=[$(rpc_requests)]"
# P6 /posture allow, then Bash spawns a child that sees the env var.
probe_init P-cmd-allow-child-env; guard_profile
scenario "{\"steps\":[{\"tool\":\"bash\",\"args\":{\"command\":\"printf %s \\\"\$PI_GUARD_POSTURE\\\" > $W/ws/child-env\"}},{\"text\":\"ok\"}]}"
PI_ENV="PI_GUARD_PROFILE_CONFIG=$W/profiles.json" RPC_UI_POLICY=ignore rpc_run \
  '[{"send":{"id":"c1","type":"prompt","message":"/posture allow"},"settle":true},{"send":{"id":"p1","type":"prompt","message":"go"},"settle":true}]' \
  --no-session -e "$GUARD"
record OBSERVED P./posture-allow.child-env "child saw PI_GUARD_POSTURE=[$(cat "$W/ws/child-env" 2>/dev/null)]"
