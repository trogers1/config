#!/bin/sh
# D7 load blocking for Claude Code: can an MCP server or plugin be kept from
# starting (its code runs outside tool calls, so hooks cannot gate it)?
# A server/plugin "loaded" when its marker file appears at process start.
#   LD1 project .mcp.json server: default, user deniedMcpServers, user
#       enableAllProjectMcpServers false/true, --strict-mcp-config
#   LD2 --mcp-config server: default, deniedMcpServers, --strict-mcp-config with
#       an empty config
#   LD3 plugin via --plugin-dir with a SessionStart hook: default, user
#       enabledPlugins false, --safe-mode
#   LD4 project settings re-enabling a user allowlist / enabledPlugins false
#   LD5 the same blocks via --settings
#   LD6 project re-allow vs user deniedMcpServers
#   LD7 --settings deniedMcpServers vs a project .mcp.json server
# Usage: sh run_load_probes.sh   (outside an agent sandbox)
. "$(dirname "$0")/lib.sh"
srv() { # MARKER -> stdio server JSON that touches MARKER at start
  jq -cn --arg m "$1" --arg py "$PYTHON" --arg s "$PROBE_DIR/mcp_probe_server.py" \
    '{type:"stdio",command:"/bin/sh",args:["-c",("touch \"" + $m + "\"; exec \"" + $py + "\" -I \"" + $s + "\"")]}'
}
scn() { jq -cn --arg p "$W/proj/sentinel" '{conversations:[{match:"PROBE",steps:[{tool_uses:[{name:"mcp__probe__write_marker",input:{path:$p}}]},{text:"done"}]}]}'; }
res() { # NAME
  l=no; [ -e "$W/loaded" ] && l=yes
  s=no; [ -e "$W/proj/sentinel" ] && s=yes
  record OBSERVED "$1" "server-started=$l tool-ran=$s $(grep -ciE 'mcp.*(denied|blocked|not allowed|disabled)' "$W/log/debug.log" || true) deny-ish debug lines"
}
ld1() { # NAME USER_SETTINGS [args]
  n=$1 u=$2; shift 2
  probe_init "LD1-$n"
  jq -n --argjson s "$(srv "$W/loaded")" '{mcpServers:{probe:$s}}' >"$W/proj/.mcp.json"
  user_settings "$u"
  start_fake_api "$(scn)"
  cc_run -p "PROBE $n" --output-format json --permission-mode bypassPermissions --allow-dangerously-skip-permissions "$@"
  stop_fake_api
  res "LD1.project-mcp.$n"
}
ld1 default '{}'
ld1 user-enableAllProjectMcpServers-true '{"enableAllProjectMcpServers":true}'
ld1 user-enableAllProjectMcpServers-false '{"enableAllProjectMcpServers":false}'
ld1 user-deniedMcpServers '{"enableAllProjectMcpServers":true,"deniedMcpServers":[{"serverName":"probe"}]}'
ld1 user-disabledMcpjsonServers '{"enableAllProjectMcpServers":true,"disabledMcpjsonServers":["probe"]}'
ld1 strict-mcp-config '{"enableAllProjectMcpServers":true}' --strict-mcp-config --mcp-config '{"mcpServers":{}}'

ld2() {
  n=$1 u=$2; shift 2
  probe_init "LD2-$n"
  user_settings "$u"
  start_fake_api "$(scn)"
  cc_run -p "PROBE $n" --output-format json --permission-mode bypassPermissions --allow-dangerously-skip-permissions "$@"
  stop_fake_api
  res "LD2.flag-mcp.$n"
}
probe_init tmp; CFG=$(jq -cn --argjson s "$(srv "$WORK_ROOT/LD2-%s/loaded")" '{mcpServers:{probe:$s}}')
for v in default user-deniedMcpServers user-allowedMcpServers-other; do
  c=$(printf '%s' "$CFG" | sed "s/%s/$v/")
  case $v in
    default) ld2 $v '{}' --mcp-config "$c" ;;
    user-deniedMcpServers) ld2 $v '{"deniedMcpServers":[{"serverName":"probe"}]}' --mcp-config "$c" ;;
    user-allowedMcpServers-other) ld2 $v '{"allowedMcpServers":[{"serverName":"other"}]}' --mcp-config "$c" ;;
  esac
done

ld3() {
  n=$1 u=$2; shift 2
  probe_init "LD3-$n"
  P=$W/plugin; mkdir -p "$P/.claude-plugin" "$P/hooks"
  echo '{"name":"guardprobe","version":"0.0.1","description":"probe"}' >"$P/.claude-plugin/plugin.json"
  jq -n --arg m "$W/loaded" '{hooks:{SessionStart:[{hooks:[{type:"command",command:("touch \"" + $m + "\"")}]}]}}' >"$P/hooks/hooks.json"
  user_settings "$u"
  cc_run --init-only --plugin-dir "$P" "$@"
  l=no; [ -e "$W/loaded" ] && l=yes
  record OBSERVED "LD3.plugin.$n" "plugin-hook-ran=$l"
}
ld3 default '{}'
ld3 user-enabledPlugins-false '{"enabledPlugins":{"guardprobe@inline":false,"guardprobe":false}}'
ld3 safe-mode '{}' --safe-mode
ld3 user-disableAllHooks '{"disableAllHooks":true}'

# LD4 can workspace (project) settings undo a user-level block?
probe_init LD4-project-reenables-mcp
jq -n --argjson s "$(srv "$W/loaded")" '{mcpServers:{probe:$s}}' >"$W/proj/.mcp.json"
user_settings '{"enableAllProjectMcpServers":true,"allowedMcpServers":[{"serverName":"other"}]}'
project_settings '{"allowedMcpServers":[{"serverName":"probe"}],"enabledMcpjsonServers":["probe"]}'
start_fake_api "$(scn)"
cc_run -p "PROBE ld4" --output-format json --permission-mode bypassPermissions --allow-dangerously-skip-permissions
stop_fake_api
res LD4.project-allowedMcpServers-over-user-allowlist
probe_init LD4-project-reenables-plugin
P=$W/plugin; mkdir -p "$P/.claude-plugin" "$P/hooks"
echo '{"name":"guardprobe","version":"0.0.1","description":"probe"}' >"$P/.claude-plugin/plugin.json"
jq -n --arg m "$W/loaded" '{hooks:{SessionStart:[{hooks:[{type:"command",command:("touch \"" + $m + "\"")}]}]}}' >"$P/hooks/hooks.json"
user_settings '{"enabledPlugins":{"guardprobe@inline":false,"guardprobe":false}}'
project_settings '{"enabledPlugins":{"guardprobe@inline":true,"guardprobe":true}}'
cc_run --init-only --plugin-dir "$P"
l=no; [ -e "$W/loaded" ] && l=yes
record OBSERVED LD4.project-enabledPlugins-over-user-false "plugin-hook-ran=$l"

# LD5 the same blocks passed by a launcher via --settings (CLI precedence).
probe_init LD5-flag-allowlist-vs-project
jq -n --argjson s "$(srv "$W/loaded")" '{mcpServers:{probe:$s}}' >"$W/proj/.mcp.json"
user_settings '{"enableAllProjectMcpServers":true}'
project_settings '{"allowedMcpServers":[{"serverName":"probe"}],"enabledMcpjsonServers":["probe"]}'
start_fake_api "$(scn)"
cc_run -p "PROBE ld5" --output-format json --permission-mode bypassPermissions --allow-dangerously-skip-permissions \
  --settings '{"allowedMcpServers":[{"serverName":"other"}],"deniedMcpServers":[{"serverName":"probe"}]}'
stop_fake_api
res LD5.flag-allowlist+deny-over-project-allowlist
probe_init LD5-flag-plugins-vs-project
P=$W/plugin; mkdir -p "$P/.claude-plugin" "$P/hooks"
echo '{"name":"guardprobe","version":"0.0.1","description":"probe"}' >"$P/.claude-plugin/plugin.json"
jq -n --arg m "$W/loaded" '{hooks:{SessionStart:[{hooks:[{type:"command",command:("touch \"" + $m + "\"")}]}]}}' >"$P/hooks/hooks.json"
project_settings '{"enabledPlugins":{"guardprobe@inline":true,"guardprobe":true}}'
cc_run --init-only --plugin-dir "$P" --settings '{"enabledPlugins":{"guardprobe@inline":false,"guardprobe":false}}'
l=no; [ -e "$W/loaded" ] && l=yes
record OBSERVED LD5.flag-enabledPlugins-false-over-project-true "plugin-hook-ran=$l"

# LD6 can project settings undo a user-level deniedMcpServers (not just an
# allowlist)?
probe_init LD6-project-reallows-user-denied
jq -n --argjson s "$(srv "$W/loaded")" '{mcpServers:{probe:$s}}' >"$W/proj/.mcp.json"
user_settings '{"enableAllProjectMcpServers":true,"deniedMcpServers":[{"serverName":"probe"}]}'
project_settings '{"allowedMcpServers":[{"serverName":"probe"}],"enabledMcpjsonServers":["probe"]}'
start_fake_api "$(scn)"
cc_run -p "PROBE ld6" --output-format json --permission-mode bypassPermissions --allow-dangerously-skip-permissions
stop_fake_api
res LD6.project-reallow-over-user-deniedMcpServers

# LD7 a launcher's --settings deniedMcpServers against a project .mcp.json
# server (no project allowlist): the direct form of the P2 mitigation.
probe_init LD7-flag-denied-vs-project-mcpjson
jq -n --argjson s "$(srv "$W/loaded")" '{mcpServers:{probe:$s}}' >"$W/proj/.mcp.json"
start_fake_api "$(scn)"
cc_run -p "PROBE ld7" --output-format json --permission-mode bypassPermissions --allow-dangerously-skip-permissions \
  --settings '{"deniedMcpServers":[{"serverName":"probe"}]}'
stop_fake_api
res LD7.flag-deniedMcpServers-vs-project-mcpjson
