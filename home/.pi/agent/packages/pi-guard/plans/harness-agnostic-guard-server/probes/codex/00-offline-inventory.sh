#!/bin/sh
# Offline inventory: version, feature flags, app-server protocol schema, and
# how a temp-home hook configuration is discovered (trust status, timeout).
# No model calls. Must run outside another Seatbelt sandbox only if you also
# want `codex sandbox`; this probe does not need it.
#
# STATUS: all four steps ran 2026-11-06 against bundled codex-cli
# 0.162.0-alpha.17.2; output in ../results/codex/.
#
# Usage: sh 00-offline-inventory.sh
. "$(dirname -- "$0")/lib.sh"

codex_env "$CODEX_BIN" --version
shasum -a 256 "$CODEX_BIN"
codesign -dv "$CODEX_BIN" 2>&1 | head -3 || true
codesign -dv /Applications/ChatGPT.app 2>&1 | grep -E 'Identifier|TeamIdentifier|Runtime' || true

codex_env "$CODEX_BIN" features list >"$PROBE_ROOT/features.txt"
grep -E '^(hooks|code_mode_host|unified_exec|multi_agent|browser_use|computer_use|plugins|apps|network_proxy|shell_zsh_fork|daemon_auto_start) ' \
  "$PROBE_ROOT/features.txt"

codex_env "$CODEX_BIN" app-server generate-json-schema --experimental --out "$PROBE_ROOT/schema" >/dev/null
/usr/bin/python3 -I - "$PROBE_ROOT/schema/codex_app_server_protocol.v2.schemas.json" <<'EOF'
import json, sys
defs = json.load(open(sys.argv[1]))["definitions"]
print("HookEventName:", defs["HookEventName"]["enum"])
print("HookSource:", defs["HookSource"]["enum"])
print("ThreadItem types:", [v["properties"]["type"]["enum"][0] for v in defs["ThreadItem"]["oneOf"]])
EOF

# Step 4: confirm the TOML hook shape, default trust status, and timeout as
# Codex itself reports them, without starting a thread.
write_hook PreToolUse '.*' deny 900
write_hook PermissionRequest '.*' deny 99999
write_hook SessionStart '.*' context 0
# One hook with no timeout key, to read the default.
cat >>"$PROBE_HOME/config.toml" <<EOF2

[[hooks.UserPromptSubmit]]
[[hooks.UserPromptSubmit.hooks]]
type = "command"
command = "PROBE_MODE=noop PROBE_LOG=$PROBE_LOG /usr/bin/python3 -I $PROBE_DIR/hooks/decide.py"
EOF2
{
  printf '%s\n' '{"id":1,"method":"initialize","params":{"clientInfo":{"name":"guard-probe","version":"0"}}}'
  printf '%s\n' '{"method":"initialized"}'
  printf '%s\n' "{\"id\":2,\"method\":\"hooks/list\",\"params\":{\"cwds\":[\"$PROBE_WS\"]}}"
  printf '%s\n' '{"id":3,"method":"configRequirements/read"}'
  sleep 3
} | codex_env "$CODEX_BIN" app-server --listen stdio:// >"$PROBE_ROOT/app-server.jsonl" 2>"$PROBE_ROOT/app-server.err" || true
/usr/bin/python3 -I - "$PROBE_ROOT/app-server.jsonl" <<'EOF'
import json, sys
for line in open(sys.argv[1]):
    msg = json.loads(line)
    if msg.get("id") == 2:
        for entry in msg["result"]["data"]:
            for hook in entry["hooks"]:
                print("hook", hook["eventName"], "matcher=", hook.get("matcher"), "trust=", hook["trustStatus"],
                      "enabled=", hook["enabled"], "timeoutSec=", hook["timeoutSec"],
                      "source=", hook["source"])
            print("warnings", entry["warnings"], "errors", entry["errors"])
    if msg.get("id") == 3:
        print("requirements", msg.get("result"))
EOF
