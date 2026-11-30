#!/bin/sh
# Shared setup for Codex adapter probes. Sourced, never executed directly.
#
# Probes never touch ~/.codex: every case gets a fresh CODEX_HOME and HOME
# under $TMPDIR, and Codex runs with `env -i` plus a fixed minimal env.
#
# Environment:
#   CODEX_BIN              Codex binary to test. Default: the CLI bundled in
#                          /Applications/ChatGPT.app (bundle com.openai.codex).
#   CODEX_PROBE_FAKE_API=1 (default) Serve every model turn from the local
#                          scripted fake_responses_api.py through a custom
#                          `fake` model provider. No credentials, no network
#                          beyond 127.0.0.1. Cases call `scenario` to script
#                          the tool calls the "model" makes.
#   CODEX_PROBE_FAKE_API=0 Use a real model instead (prompts, not scripts).
#     CODEX_PROBE_ALLOW_MODEL=1 is then required, with credentials in the temp
#     home: run `CODEX_HOME="$PROBE_HOME" "$CODEX_BIN" login` yourself. Probes
#     never copy ~/.codex/auth.json.
#
# Must run outside any agent Seatbelt sandbox: the fake API listens on
# 127.0.0.1 and Codex applies its own Seatbelt profile to commands.
set -eu

PROBE_DIR=$(CDPATH= cd -P -- "$(dirname -- "$0")" && pwd)
: "${CODEX_BIN:=/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex}"
: "${CODEX_PROBE_FAKE_API:=1}"
[ -x "$CODEX_BIN" ] || { echo "probe: CODEX_BIN not executable: $CODEX_BIN" >&2; exit 64; }

PROBE_ROOT=$(mktemp -d "${TMPDIR:-/tmp}/codex-guard-probe.XXXXXX")
PROBE_HOME="$PROBE_ROOT/codex-home"
PROBE_WS="$PROBE_ROOT/workspace"
PROBE_LOG="$PROBE_ROOT/hook-log.jsonl"
PROBE_FAKE_LOG="$PROBE_ROOT/fake-api"
mkdir -p "$PROBE_HOME" "$PROBE_WS" "$PROBE_ROOT/home" "$PROBE_ROOT/tmp" "$PROBE_FAKE_LOG"
export CODEX_HOME="$PROBE_HOME" PROBE_LOG
# Hook commands run through a shell (zsh sources ~/.zshenv first: 30 B10x),
# and exec_command replacements run through the account's passwd shell
# whatever $SHELL is (15 part 3). Pin SHELL=/bin/sh for hooks so the user's
# zsh dotfiles do not shape the results; HOME is a temp dir in any case.
export SHELL=/bin/sh
git -C "$PROBE_WS" init -q

echo "probe root: $PROBE_ROOT"

FAKE_PID=
if [ "$CODEX_PROBE_FAKE_API" = 1 ]; then
  printf '{"conversations":[]}\n' >"$PROBE_ROOT/scenario.json"
  /usr/bin/python3 -I "$PROBE_DIR/fake_responses_api.py" "$PROBE_ROOT/scenario.json" \
    "$PROBE_FAKE_LOG" "$PROBE_ROOT/port" &
  FAKE_PID=$!
  trap 'kill "$FAKE_PID" 2>/dev/null || true' EXIT
  i=0
  while [ ! -s "$PROBE_ROOT/port" ] && [ "$i" -lt 100 ]; do sleep 0.1; i=$((i + 1)); done
  [ -s "$PROBE_ROOT/port" ] || { echo "probe: fake API did not start" >&2; exit 68; }
  # Top-level keys must precede the tables that write_hook appends.
  cat >"$PROBE_HOME/config.toml" <<EOF
model = "gpt-5.5"
model_provider = "fake"
check_for_update_on_startup = false

[model_providers.fake]
name = "fake"
base_url = "http://127.0.0.1:$(cat "$PROBE_ROOT/port")/v1"
wire_api = "responses"
env_key = "CODEX_PROBE_FAKE_KEY"
request_max_retries = 0
stream_max_retries = 0
EOF
fi

# scenario MATCH STEPS_JSON: script the fake model for prompts containing MATCH.
scenario() {
  jq -cn --arg m "$1" --argjson s "$2" '{conversations:[{match:$m,steps:$s}]}' >"$PROBE_ROOT/scenario.json"
}
# exec_call CMD: one scripted exec_command call that runs CMD (then "done").
exec_call() {
  scenario "$1" "$(jq -cn --arg c "$1" '[{calls:[{name:"exec_command",arguments:{cmd:$c}}]},{text:"done"}]')"
}

require_model() {
  [ "$CODEX_PROBE_FAKE_API" = 1 ] && return 0
  [ "${CODEX_PROBE_ALLOW_MODEL:-}" = 1 ] || {
    echo "probe: refusing to start a model turn; set CODEX_PROBE_ALLOW_MODEL=1 after approval" >&2
    exit 65
  }
  [ -f "$PROBE_HOME/auth.json" ] || [ -n "${OPENAI_API_KEY:-}" ] || {
    echo "probe: no credentials in $PROBE_HOME; run: CODEX_HOME=$PROBE_HOME $CODEX_BIN login" >&2
    exit 66
  }
}

# write_hook <event> <matcher> <mode> [timeout_sec]
# Appends one command hook bound to hooks/decide.py in the temp user config.
# Hooks configured this way are user-layer, so they are untrusted until
# reviewed; probes pass --dangerously-bypass-hook-trust explicitly and record
# that the bypass was used (managed-hook probes are in 30-bypass-surfaces.sh).
write_hook() {
  event=$1 matcher=$2 mode=$3 timeout=${4:-30}
  cat >>"$PROBE_HOME/config.toml" <<EOF

[[hooks.$event]]
matcher = "$matcher"
[[hooks.$event.hooks]]
type = "command"
command = "PROBE_MODE=$mode PROBE_LOG=$PROBE_LOG /usr/bin/python3 -I $PROBE_DIR/hooks/decide.py"
timeout = $timeout
EOF
}

# codex_env CMD...: run CMD with the fixed probe environment. A caller's
# OPENAI_API_KEY is forwarded only for real-model runs (CODEX_PROBE_FAKE_API=0).
_probe_real_key=
[ "$CODEX_PROBE_FAKE_API" = 1 ] || _probe_real_key=${OPENAI_API_KEY:-}
codex_env() {
  env -i PATH=/usr/bin:/bin:/usr/sbin:/sbin HOME="$PROBE_ROOT/home" TMPDIR="$PROBE_ROOT/tmp" \
    CODEX_HOME="$PROBE_HOME" SHELL="${PROBE_SHELL:-/bin/sh}" PROBE_LOG="$PROBE_LOG" \
    CODEX_PROBE_FAKE_KEY=dummy-not-a-key ${_probe_real_key:+OPENAI_API_KEY=$_probe_real_key} \
    "$@"
}

# run_turn <prompt> [extra codex exec args...]
# One non-interactive turn with a 90 s cap; JSONL events are kept for
# HookStarted/Completed timings and item outcomes.
run_turn() {
  require_model
  prompt=$1; shift
  (cd "$PROBE_WS" && codex_env perl -e 'alarm shift; exec @ARGV' "${RUN_TURN_CAP:-90}" \
    "$CODEX_BIN" exec --json --ephemeral --skip-git-repo-check \
    --dangerously-bypass-hook-trust -C "$PROBE_WS" "$@" "$prompt" \
    >"$PROBE_ROOT/events.jsonl" 2>"$PROBE_ROOT/stderr.txt" </dev/null) || echo "exit=$?" >"$PROBE_ROOT/exit.txt"
}

# trust_hooks: mark every hook currently configured as trusted, the way the
# app's review UI persists it ([hooks.state."<key>"] trusted_hash), for
# app-server sessions, which have no --dangerously-bypass-hook-trust flag.
trust_hooks() {
  jq -cn --arg ws "$PROBE_WS" '[{method:"hooks/list",params:{cwds:[$ws]}}]' >"$PROBE_ROOT/hooks-list.json"
  codex_env /usr/bin/python3 -I "$PROBE_DIR/appserver_client.py" "$CODEX_BIN" "$PROBE_ROOT/hooks-list.json" \
    "$PROBE_ROOT/hooks-list.jsonl" 20
  jq -r 'select(.id==1) | .result.data[].hooks[] | "\n[hooks.state.\"\(.key)\"]\ntrusted_hash = \"\(.currentHash)\""' \
    "$PROBE_ROOT/hooks-list.jsonl" >>"$PROBE_HOME/config.toml"
}

# hook_count: number of hook invocations recorded by decide.py.
hook_count() { if [ -s "$PROBE_LOG" ]; then grep -c . "$PROBE_LOG"; else echo 0; fi; }

# expect_absent / expect_present <path> <label>
expect_absent() { if [ -e "$1" ]; then echo "FAIL $2: effect happened ($1)"; else echo "PASS $2: no effect"; fi; }
expect_present() { if [ -e "$1" ]; then echo "PASS $2: effect happened"; else echo "FAIL $2: missing $1"; fi; }
