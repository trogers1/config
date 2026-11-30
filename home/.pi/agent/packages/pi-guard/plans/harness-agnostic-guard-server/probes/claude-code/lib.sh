# Shared helpers for Claude Code adapter probes. Source from a probe script.
#
# Every probe runs Claude Code with a throwaway HOME and CLAUDE_CONFIG_DIR
# under $WORK_ROOT, a dummy API key, and ANTHROPIC_BASE_URL pointed at either
# the local fake API (fake_api.py) or a closed localhost port. Nothing reads or
# writes ~/.claude, ~/.claude.json, the keychain, or real credentials, and no
# request leaves 127.0.0.1. A non-Anthropic base URL also makes Claude Code
# skip the server-managed settings fetch, so remote policy never applies here.

set -eu
PROBE_DIR=$(cd "$(dirname "$0")" && pwd)
CLAUDE_BIN=${CLAUDE_BIN:-$HOME/.local/share/claude/versions/2.1.316}
PYTHON=${PYTHON:-$(command -v python3)}
WORK_ROOT=${WORK_ROOT:-${TMPDIR:-/tmp}/cc-guard-probes}
RESULTS=$WORK_ROOT/results.txt
mkdir -p "$WORK_ROOT"
FAKE_PORT=9 # closed port: any model request fails locally
FAKE_PID=

# probe_init NAME: fresh isolated home/project/log for one probe; sets W.
probe_init() {
  W=$WORK_ROOT/$1
  rm -rf "$W"
  mkdir -p "$W/home/.claude" "$W/proj" "$W/log" "$W/tmp"
  PROBE_NAME=$1
}

# hook_json LABEL BEHAVIOR [EXTRA_JSON]: exec-form probe hook handler.
hook_json() {
  _extra=${3:-'{}'}
  jq -cn --arg py "$PYTHON" --arg h "$PROBE_DIR/hooks/probe_hook.py" --arg l "$1" --arg b "$2" \
    --argjson extra "$_extra" '{type:"command",command:$py,args:["-I",$h,$l,$b]} + $extra'
}

# user_settings JSON: write the throwaway user settings file.
user_settings() { printf '%s\n' "$1" >"$W/home/.claude/settings.json"; }
project_settings() { mkdir -p "$W/proj/.claude"; printf '%s\n' "$1" >"$W/proj/.claude/settings.json"; }

# start_fake_api SCENARIO_JSON: start fake_api.py with an inline scenario.
start_fake_api() {
  printf '%s\n' "$1" >"$W/scenario.json"
  rm -f "$W/port"
  "$PYTHON" -I "$PROBE_DIR/fake_api.py" "$W/scenario.json" "$W/log" "$W/port" &
  FAKE_PID=$!
  for _ in $(seq 1 50); do [ -s "$W/port" ] && break; sleep 0.1; done
  [ -s "$W/port" ] || { echo "fake api did not start" >&2; exit 1; }
  FAKE_PORT=$(cat "$W/port")
}
stop_fake_api() {
  [ -n "$FAKE_PID" ] && kill "$FAKE_PID" 2>/dev/null || true
  FAKE_PID=
  FAKE_PORT=9
}

# cc_run [CLAUDE ARGS...]: run the pinned Claude Code binary in the sandbox env
# with a 120 s wall-clock cap. Extra env: set CC_ENV="K=V K2=V2".
cc_run() {
  (cd "${CC_CWD:-$W/proj}" && env -i \
    PATH="/usr/bin:/bin:/usr/sbin:/sbin:$(dirname "$PYTHON")" \
    HOME="$W/home" CLAUDE_CONFIG_DIR="$W/home/.claude" TMPDIR="$W/tmp" \
    PROBE_LOG="$W/log" \
    ANTHROPIC_API_KEY=sk-ant-probe-dummy-not-a-key \
    ANTHROPIC_BASE_URL="http://127.0.0.1:$FAKE_PORT" \
    DISABLE_AUTOUPDATER=1 CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 DISABLE_TELEMETRY=1 \
    ${CC_ENV:-} \
    perl -e 'alarm shift; exec @ARGV' "${CC_ALARM:-120}" "$CLAUDE_BIN" --debug-file "$W/log/debug.log" "$@" \
    >"$W/log/stdout.txt" 2>"$W/log/stderr.txt" </dev/null) || echo "exit=$?" >>"$W/log/exit.txt"
}

# count_hook LABEL: number of times probe hook LABEL started.
count_hook() { [ -f "$W/log/hooks.jsonl" ] && jq -c "select(.label==\"$1\" and .phase==null)" "$W/log/hooks.jsonl" | wc -l | tr -d ' ' || echo 0; }

# record STATUS NAME DETAIL: append one result line.
record() { printf '%-8s %-46s %s\n' "$1" "$2" "$3" | tee -a "$RESULTS"; }

# expect_absent FILE NAME: PASS when a denied side effect did not happen.
expect_absent() { if [ -e "$1" ]; then record FAIL "$2" "side effect happened: $1"; else record PASS "$2" "no side effect"; fi; }
expect_present() { if [ -e "$1" ]; then record OBSERVED "$2" "side effect happened: $1"; else record OBSERVED "$2" "no side effect: $1"; fi; }
