# Shared helpers for Pi probes. Source from a probe script.
#
# Every probe runs the managed Pi release binary directly with a throwaway
# HOME and PI_CODING_AGENT_DIR under $WORK_ROOT, `--offline`, and the
# scripted-provider extension as the only model. Nothing reads or writes
# ~/.pi/agent (settings, trust, sessions, auth) and no request leaves the host.
# Must run outside an agent sandbox (tmux sockets, Seatbelt nesting).

set -eu
PROBE_DIR=$(cd "$(dirname "$0")" && pwd)
PI_VERSION=${PI_VERSION:-1.3.0}
PI_BIN=${PI_BIN:-$HOME/.pi/agent/install/releases/$PI_VERSION/node_modules/.bin/pi}
NODE_DIR=$(dirname "$(command -v node)")
GUARD_PKG=$(cd "$PROBE_DIR/../../../.." && pwd) # home/.pi/agent/packages/pi-guard
WORK_ROOT=${WORK_ROOT:-${TMPDIR:-/tmp}/pi-guard-probes}
RESULTS=$WORK_ROOT/results.txt
PROVIDER=$PROBE_DIR/extensions/scripted-provider.mjs
mkdir -p "$WORK_ROOT"

# probe_init NAME: fresh isolated home/agent dir/workspace/log; sets W.
probe_init() {
  W=$WORK_ROOT/$1
  rm -rf "$W"
  mkdir -p "$W/home" "$W/agent" "$W/ws" "$W/log" "$W/tmp"
  printf '{}\n' >"$W/agent/settings.json"
  PROBE_NAME=$1
}

# scenario JSON: write the scripted model's steps.
scenario() { printf '%s\n' "$1" >"$W/scenario.json"; }

# pi_env: the env -i prefix used by every run (CC_ENV-style extras in PI_ENV).
pi_env() {
  echo env -i PATH="$NODE_DIR:/usr/bin:/bin:/usr/sbin:/sbin" HOME="$W/home" \
    PI_CODING_AGENT_DIR="$W/agent" TMPDIR="$W/tmp" PI_OFFLINE=1 \
    PI_PROBE_SCENARIO="$W/scenario.json" PI_PROBE_LOG="$W/log" TERM=xterm-256color
}

# pi_run [PI ARGS...]: run Pi from the workspace with a 60 s cap; stdout,
# stderr, and exit code land in $W/log.
pi_run() {
  _rc=0
  # shellcheck disable=SC2046
  (cd "$W/ws" && $(pi_env) ${PI_ENV:-} \
    perl -e 'alarm shift; exec @ARGV' 60 "$PI_BIN" --offline --provider probe --model scripted \
    -e "$PROVIDER" "$@" >"$W/log/stdout.txt" 2>"$W/log/stderr.txt" <"${PI_STDIN:-/dev/null}") || _rc=$?
  echo "$_rc" >"$W/log/exit.txt"
}

# record STATUS NAME DETAIL: append one result line.
record() { printf '%-8s %-44s %s\n' "$1" "$2" "$3" | tee -a "$RESULTS"; }
