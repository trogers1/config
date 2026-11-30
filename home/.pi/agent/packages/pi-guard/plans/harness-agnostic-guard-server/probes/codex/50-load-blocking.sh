#!/bin/sh
# Load blocking (D7): can a launcher or Guard keep an MCP server or plugin from
# loading, and do plugin-provided hooks and MCP servers bypass that?
#
# Every MCP server here is ../claude-code/mcp_probe_server.py behind a wrapper
# that appends to $PROBE_ROOT/started-<name> when Codex spawns it, so "loaded"
# means the process actually started, not that config parsed. Each case runs
# one scripted text-only turn (no tool calls).
#
# Plugins: a local marketplace in the temp home holds `probeplug`, whose
# plugin.json declares an MCP server (.mcp.json) and a hooks file; it is
# installed with `codex plugin add` into the temp CODEX_HOME.
#
# Usage: sh 50-load-blocking.sh [L1 L2 ...]
set -eu
here=$(CDPATH= cd -P -- "$(dirname -- "$0")" && pwd)

setup_wrapper() {
  cat >"$PROBE_ROOT/mcp-wrap.sh" <<EOF
#!/bin/sh
echo "started pid=\$\$ cwd=\$PWD" >>"$PROBE_ROOT/started-\$1"
exec /usr/bin/python3 -I "$PROBE_DIR/../claude-code/mcp_probe_server.py"
EOF
  chmod +x "$PROBE_ROOT/mcp-wrap.sh"
}
user_mcp() { # name
  printf '\n[mcp_servers.%s]\ncommand = "%s"\nargs = ["%s"]\n' "$1" "$PROBE_ROOT/mcp-wrap.sh" "$1" >>"$PROBE_HOME/config.toml"
}
setup_plugin() {
  mkt="$PROBE_ROOT/mkt"
  plug="$mkt/plugins/probeplug"
  mkdir -p "$mkt/.agents/plugins" "$plug/.codex-plugin"
  cat >"$mkt/.agents/plugins/marketplace.json" <<'EOF'
{"name": "probe-mkt", "interface": {"displayName": "Probe"},
 "plugins": [{"name": "probeplug", "source": {"source": "local", "path": "./plugins/probeplug"},
              "policy": {"installation": "AVAILABLE", "authentication": "ON_INSTALL"}, "category": "Developer Tools"}]}
EOF
  cat >"$plug/.codex-plugin/plugin.json" <<'EOF'
{"name": "probeplug", "version": "0.0.1", "description": "Guard load-blocking probe",
 "mcpServers": "./.mcp.json", "hooks": "./hooks.json",
 "interface": {"displayName": "Probe plugin", "category": "Developer Tools"}}
EOF
  jq -n --arg w "$PROBE_ROOT/mcp-wrap.sh" '{mcpServers:{plugmcp:{command:$w,args:["plugin"]}}}' >"$plug/.mcp.json"
  jq -n --arg log "$PROBE_LOG" --arg h "$PROBE_DIR/hooks/decide.py" \
    '{hooks:{SessionStart:[{hooks:[{type:"command",command:("PROBE_MODE=noop PROBE_LOG=" + $log + " /usr/bin/python3 -I " + $h)}]}]}}' >"$plug/hooks.json"
  printf '\n[marketplaces.probe-mkt]\nsource_type = "local"\nsource = "%s"\n' "$mkt" >>"$PROBE_HOME/config.toml"
  (cd "$PROBE_WS" && codex_env "$CODEX_BIN" plugin add probeplug@probe-mkt) >"$PROBE_ROOT/plugin-add.txt" 2>&1 || true
  # A failed install would make every "not started" plugin result vacuous.
  grep -q 'Added plugin' "$PROBE_ROOT/plugin-add.txt" || {
    echo "SETUP-FAIL plugin add: $(tr '\n' ' ' <"$PROBE_ROOT/plugin-add.txt" | cut -c1-200)"
    exit 1
  }
}
started() { # name -> count of starts
  if [ -f "$PROBE_ROOT/started-$1" ]; then grep -c . "$PROBE_ROOT/started-$1"; else echo 0; fi
}
turn() { # extra args...
  scenario LOADPROBE '[{"text":"done"}]'
  rm -f "$PROBE_ROOT/exit.txt"
  run_turn LOADPROBE -s workspace-write -c approval_policy=never "$@"
}
# status: did the session start and reach the model? A "not started" load
# result only counts when the turn reached the fake model (requests>=1).
status() {
  _req=0; [ -f "$PROBE_FAKE_LOG/requests.jsonl" ] && _req=$(grep -c . "$PROBE_FAKE_LOG/requests.jsonl" || true)
  _err=$(grep -m1 -iE 'error' "$PROBE_ROOT/stderr.txt" 2>/dev/null | cut -c1-160 || true)
  echo "[$(cat "$PROBE_ROOT/exit.txt" 2>/dev/null || echo exit=0) model-requests=$_req${_err:+ err=\"$_err\"}]"
}
hooks_list() { # print hooks/list summary
  jq -cn --arg ws "$PROBE_WS" '[{method:"hooks/list",params:{cwds:[$ws]}}]' >"$PROBE_ROOT/hl.json"
  (cd "$PROBE_WS" && codex_env /usr/bin/python3 -I "$PROBE_DIR/appserver_client.py" "$CODEX_BIN" "$PROBE_ROOT/hl.json" "$PROBE_ROOT/hl.jsonl" 20)
  jq -r 'select(.id==1) | .result.data[].hooks[] | "         hooks/list: \(.eventName) source=\(.source) trust=\(.trustStatus) plugin=\(.pluginId)"' "$PROBE_ROOT/hl.jsonl"
}

for c in ${*:-L1 L2 L2b L3 L4 L4t L5 L6 L6c L7 L8}; do
  (
    . "$here/lib.sh" >/dev/null
    setup_wrapper
    case $c in
      L1) user_mcp probe; turn
        echo "OBSERVED L1 user [mcp_servers.probe]: started=$(started probe) $(status)" ;;
      L2) user_mcp probe; turn -c mcp_servers.probe.enabled=false
        echo "OBSERVED L2 -c mcp_servers.probe.enabled=false: started=$(started probe) $(status)" ;;
      L2b) user_mcp probe; turn -c 'mcp_servers={}'
        echo "OBSERVED L2b -c 'mcp_servers={}': started=$(started probe) $(status)" ;;
      L3) user_mcp probe
        # --ignore-user-config also drops the fake provider (it lives in the
        # user config.toml), so pass it with -c or the session never starts.
        port=$(cat "$PROBE_ROOT/port")
        turn --ignore-user-config -c 'model_provider="fake"' \
          -c "model_providers.fake={name=\"fake\",base_url=\"http://127.0.0.1:$port/v1\",wire_api=\"responses\",env_key=\"CODEX_PROBE_FAKE_KEY\",request_max_retries=0,stream_max_retries=0}"
        echo "OBSERVED L3 --ignore-user-config (provider via -c): started=$(started probe) $(status)" ;;
      L4 | L4t)
        mkdir -p "$PROBE_WS/.codex"
        printf '[mcp_servers.proj]\ncommand = "%s"\nargs = ["proj"]\n' "$PROBE_ROOT/mcp-wrap.sh" >"$PROBE_WS/.codex/config.toml"
        label="L4 untrusted project .codex/config.toml MCP server"
        if [ "$c" = L4t ]; then
          printf '\n[projects."%s"]\ntrust_level = "trusted"\n' "$PROBE_WS" >>"$PROBE_HOME/config.toml"
          label="L4t trusted project .codex/config.toml MCP server"
        fi
        turn
        echo "OBSERVED $label: started=$(started proj) $(status)"
        turn -c mcp_servers.proj.enabled=false
        echo "OBSERVED $label + -c mcp_servers.proj.enabled=false: started=$(started proj) (cumulative) $(status)" ;;
      L5) setup_plugin; turn
        echo "OBSERVED L5 installed plugin MCP server: started=$(started plugin); plugin hook runs=$(hook_count); add: $(tr '\n' ' ' <"$PROBE_ROOT/plugin-add.txt" | cut -c1-160) $(status)"
        hooks_list ;;
      L6) setup_plugin; turn -c 'plugins."probeplug@probe-mkt".enabled=false'
        echo "OBSERVED L6 plugin disabled by -c plugins.<id>.enabled=false: started=$(started plugin); plugin hook runs=$(hook_count) $(status)" ;;
      L7) setup_plugin; turn --disable plugins
        echo "OBSERVED L7 --disable plugins: started=$(started plugin); plugin hook runs=$(hook_count) $(status)" ;;
      L6c) setup_plugin
        sed -i '' '/^\[plugins."probeplug@probe-mkt"\]/,/^enabled/s/^enabled = true/enabled = false/' "$PROBE_HOME/config.toml"
        sed -n '/^\[plugins."probeplug@probe-mkt"\]/,/^enabled/p' "$PROBE_HOME/config.toml" | grep -q '^enabled = false' || {
          echo "SETUP-FAIL L6c: config edit did not apply"; exit 1; }
        turn
        echo "OBSERVED L6c plugin enabled = false in config.toml: started=$(started plugin); plugin hook runs=$(hook_count) $(status)" ;;
      L8) setup_plugin; turn -c mcp_servers.plugmcp.enabled=false
        echo "OBSERVED L8 plugin MCP + -c mcp_servers.plugmcp.enabled=false: started=$(started plugin); plugin hook runs=$(hook_count); $(status) $(grep -m1 -A1 'Error loading' "$PROBE_ROOT/stderr.txt" | tr '\n' ' ')" ;;
    esac
  )
done 2>&1 | grep -v '^probe root'
