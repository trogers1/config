#!/bin/sh
# Claude Code probes that need no model, no socket, and no credentials.
#
#   L1  version pins (CLI binary, Desktop app, Desktop-managed Claude Code)
#   L2  which flags/settings/env skip settings hooks, observed with
#       `claude --init-only`, which runs Setup + SessionStart hooks and exits
#       without a conversation
#   L3  per-call spawn cost of command-hook interpreters, outside Claude Code
#
# Usage: sh run_local_probes.sh   (results appended to $WORK_ROOT/results.txt)
. "$(dirname "$0")/lib.sh"

# ---------- L1 version pins ----------
record INFO L1.cli-version "$("$CLAUDE_BIN" --version 2>&1)"
APP=/Applications/Claude.app/Contents/Info.plist
if [ -f "$APP" ]; then
  record INFO L1.desktop-app "$(/usr/libexec/PlistBuddy -c 'Print CFBundleIdentifier' -c 'Print CFBundleShortVersionString' "$APP" | tr '\n' ' ')"
  for d in "$HOME/Library/Application Support/Claude/claude-code/"*/; do
    record INFO L1.desktop-claude-code "$(basename "$d")"
  done
fi

# ---------- L2 hook loading matrix ----------
# Each variant registers SessionStart hooks from several sources and counts
# which ran. U = user settings, P = project settings, F = --settings flag.
l2() { # NAME EXPECTATION-NOTE [claude args...]
  name=$1; shift
  note=$1; shift
  cc_run --init-only "$@"
  record OBSERVED "L2.$name" "user=$(count_hook U) project=$(count_hook P) flag=$(count_hook F) ($note)"
}
flag_settings() { # [EXTRA_KEYS_JSON]
  _x=${1:-'{}'}
  jq -cn --argjson h "$(hook_json F none)" --argjson x "$_x" '{hooks:{SessionStart:[{hooks:[$h]}]}} + $x'
}
setup_sources() { # USER_EXTRA PROJECT_EXTRA
  user_settings "$(jq -cn --argjson h "$(hook_json U none)" --argjson x "$1" '{hooks:{SessionStart:[{hooks:[$h]}]}} + $x')"
  project_settings "$(jq -cn --argjson h "$(hook_json P none)" --argjson x "$2" '{hooks:{SessionStart:[{hooks:[$h]}]}} + $x')"
}

probe_init L2-baseline; setup_sources '{}' '{}'
l2 baseline "all sources expected" --settings "$(flag_settings)"

probe_init L2-bare; setup_sources '{}' '{}'
l2 bare "--bare documents skipping settings and plugin hooks" --bare --settings "$(flag_settings)"

probe_init L2-safe-mode; setup_sources '{}' '{}'
l2 safe-mode "--safe-mode documents disabling hooks" --safe-mode --settings "$(flag_settings)"

probe_init L2-env-simple; setup_sources '{}' '{}'
CC_ENV="CLAUDE_CODE_SIMPLE=1"; l2 env-CLAUDE_CODE_SIMPLE "env var set by --bare" --settings "$(flag_settings)"

probe_init L2-env-safe; setup_sources '{}' '{}'
CC_ENV="CLAUDE_CODE_SAFE_MODE=1"; l2 env-CLAUDE_CODE_SAFE_MODE "env var set by --safe-mode" --settings "$(flag_settings)"; CC_ENV=

probe_init L2-flag-disable; setup_sources '{}' '{}'
l2 flag-disableAllHooks "--settings disableAllHooks:true" --settings "$(flag_settings '{"disableAllHooks":true}')"

probe_init L2-user-disable; setup_sources '{"disableAllHooks":true}' '{}'
l2 user-disableAllHooks "user disableAllHooks:true" --settings "$(flag_settings)"

probe_init L2-project-disable; setup_sources '{}' '{"disableAllHooks":true}'
l2 project-disableAllHooks "workspace file disables hooks incl. --settings?" --settings "$(flag_settings)"

probe_init L2-project-disable-flag-false; setup_sources '{}' '{"disableAllHooks":true}'
l2 project-true-flag-false "launcher --settings disableAllHooks:false over project true" --settings "$(flag_settings '{"disableAllHooks":false}')"

probe_init L2-setting-sources-project; setup_sources '{}' '{}'
l2 setting-sources-project "--setting-sources project drops user hooks?" --setting-sources project --settings "$(flag_settings)"

probe_init L2-setting-sources-empty; setup_sources '{}' '{}'
l2 setting-sources-empty "--setting-sources '' (as Desktop side chats pass settingSources:[])" --setting-sources "" --settings "$(flag_settings)"

probe_init L2-onfailure-schema; setup_sources '{}' '{}'
user_settings "$(jq -cn --argjson h "$(hook_json U crash '{"onFailure":"block"}')" '{hooks:{SessionStart:[{hooks:[$h]}]}}')"
cc_run --init-only
record OBSERVED L2.onFailure-accepted "user hook with onFailure:block ran=$(count_hook U); settings warnings: $(grep -c -i 'invalid\|unknown' "$W/log/debug.log" || true)"

# ---------- L3 hook interpreter spawn cost ----------
l3() { # NAME CMD...
  name=$1; shift
  start=$("$PYTHON" -c 'import time;print(time.time())')
  for _ in $(seq 1 20); do printf '{"hook_event_name":"PreToolUse"}' | "$@" >/dev/null 2>&1 || true; done
  end=$("$PYTHON" -c 'import time;print(time.time())')
  record MEASURED "L3.$name" "$("$PYTHON" -c "print(f'{($end-$start)/20*1000:.1f} ms/call')")"
}
probe_init L3; export PROBE_LOG=$W/log
l3 sh-noop sh "$PROBE_DIR/hooks/noop.sh"
l3 python-probe-hook "$PYTHON" -I "$PROBE_DIR/hooks/probe_hook.py" L3 none
l3 node-noop node -e 'process.stdin.resume();process.stdin.on("end",()=>process.exit(0))'
