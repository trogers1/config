#!/bin/sh
# Pi probes 4 and 6: what happens when an -e extension fails to load, and
# which flags/settings/events can keep extensions, project code, and MCP
# servers from loading (D7 load blocking).
#
# Failure cases also ask the scripted model to run `bash: touch sentinel`, so
# "session ran tools anyway" is observed, not inferred.
#
# Usage: sh 40-load-failures-and-blocking.sh   (outside any agent sandbox)
. "$(dirname "$0")/lib.sh"
EXT=$PROBE_DIR/extensions
STANDIN=$EXT/guard-standin.mjs
MARK=$EXT/load-marker.mjs
SOCK=${TMPDIR:-/tmp}/pi-probe-tmux.sock

# Broken extension fixtures are generated, not committed: one of them must not
# parse, and the package's lint run covers committed probe files.
BROKEN=$WORK_ROOT/broken
rm -rf "$BROKEN" && mkdir -p "$BROKEN"
printf '%s\n' 'export default function (pi) {' '  pi.on("tool_call", () => {' >"$BROKEN/syntax-error.ts"
printf '%s\n' 'throw new Error("probe: import-time failure");' 'export default function () {}' >"$BROKEN/import-throws.ts"
printf '%s\n' 'export default function () {' '  throw new Error("probe: factory failure");' '}' >"$BROKEN/factory-throws.ts"
printf '%s\n' 'import "probe-package-that-does-not-exist";' 'export default function () {}' >"$BROKEN/missing-dependency.ts"

sentinel() { [ -e "$W/ws/sentinel" ] && echo ran || echo absent; }
bash_scenario() {
  scenario "{\"steps\":[{\"tool\":\"bash\",\"args\":{\"command\":\"touch $W/ws/sentinel\"}},{\"text\":\"ok\"}]}"
}
err1() { grep -v '^\s*$' "$W/log/stderr.txt" | grep -i -m1 'error\|fail\|warn' | cut -c1-200; }

# tui_case EXT_PATH: run interactive Pi in tmux, type "go", capture screens.
tui_case() {
  tmux -S "$SOCK" kill-server 2>/dev/null || true
  # shellcheck disable=SC2046
  tmux -S "$SOCK" new-session -d -x 160 -y 50 -c "$W/ws" \
    $(pi_env) /bin/sh -c "\"\$0\" \"\$@\" 2>\"$W/log/stderr.txt\"; echo exit=\$? >\"$W/log/tui-exit.txt\"; sleep 60" \
    "$PI_BIN" --offline --provider probe --model scripted -e "$PROVIDER" --no-session -e "$1"
  sleep 6
  tmux -S "$SOCK" capture-pane -p >"$W/log/tui-start.txt"
  tmux -S "$SOCK" send-keys go Enter
  sleep 5
  tmux -S "$SOCK" capture-pane -p >"$W/log/tui-after.txt"
  tmux -S "$SOCK" kill-server 2>/dev/null || true
}

# Control: a loadable extension, so a TUI that never opens is not a harness fault.
probe_init F-control-tui; bash_scenario
tui_case "$MARK"
record OBSERVED F.control.tui "sentinel=$(sentinel) $(cat "$W/log/tui-exit.txt" 2>/dev/null || echo still-running)"

# ---------- probe 4: -e load failures ----------
for f in missing syntax-error import-throws factory-throws missing-dependency; do
  [ "$f" = missing ] && path=$BROKEN/does-not-exist.ts || path=$BROKEN/$f.ts
  probe_init "F-$f-print"; bash_scenario
  pi_run --no-session -p go -e "$path"
  record OBSERVED "F.$f.print" "exit=$(cat "$W/log/exit.txt") sentinel=$(sentinel) stderr=[$(err1)]"
  probe_init "F-$f-json"; bash_scenario
  pi_run --no-session --mode json go -e "$path"
  record OBSERVED "F.$f.json" "exit=$(cat "$W/log/exit.txt") sentinel=$(sentinel) stderr=[$(err1)]"
  probe_init "F-$f-rpc"; bash_scenario
  printf '%s\n' '[{"send":{"id":"p1","type":"prompt","message":"go"},"settle":true}]' >"$W/rpc-script.json"
  # shellcheck disable=SC2046
  (cd "$W/ws" && $(pi_env) node "$PROBE_DIR/rpc-driver.mjs" "$W/rpc-script.json" "$W/log" -- "$PI_BIN" \
    --offline --provider probe --model scripted -e "$PROVIDER" --mode rpc --no-session -e "$path") || true
  record OBSERVED "F.$f.rpc" "driver-exit=$(jq -c 'select(.driver=="exit")|.code' "$W/log/rpc.jsonl" | head -1) sentinel=$(sentinel) stderr=[$(err1)] rpc-errors=[$(jq -c 'select(.type=="extension_error" or (.type=="response" and .success==false))' "$W/log/rpc.jsonl" | head -2 | cut -c1-200 | tr '\n' ' ')]"
  # Interactive (TUI in tmux): does the session open, and what is shown? The
  # pane runs a wrapper that keeps the exit code and stderr after Pi exits.
  probe_init "F-$f-tui"; bash_scenario
  tui_case "$path"
  record OBSERVED "F.$f.tui" "sentinel=$(sentinel) $(cat "$W/log/tui-exit.txt" 2>/dev/null || echo still-running) stderr=[$(err1)] screen=[$(grep -i -m2 'error\|fail\|extension' "$W/log/tui-start.txt" | tr -s ' ' | cut -c1-120 | tr '\n' '|')]"
done

# Same failures when the extension comes from settings (how Guard loads today:
# a settings `packages` entry) rather than -e.
for f in factory-throws syntax-error; do
  probe_init "F-settings-$f-print"; bash_scenario
  printf '{"extensions":["%s"]}\n' "$BROKEN/$f.ts" >"$W/agent/settings.json"
  pi_run --no-session -p go
  record OBSERVED "F.settings-ext.$f.print" "exit=$(cat "$W/log/exit.txt") sentinel=$(sentinel) stderr=[$(err1)]"
  probe_init "F-settings-pkg-$f-print"; bash_scenario
  mkdir -p "$W/pkg/extensions" && cp "$BROKEN/$f.ts" "$W/pkg/extensions/index.ts"
  printf '{"name":"probe-broken","version":"0.0.0","keywords":["pi-package"],"pi":{"extensions":["./extensions"]}}\n' >"$W/pkg/package.json"
  printf '{"packages":["%s"]}\n' "$W/pkg" >"$W/agent/settings.json"
  pi_run --no-session -p go
  record OBSERVED "F.settings-pkg.$f.print" "exit=$(cat "$W/log/exit.txt") sentinel=$(sentinel) stderr=[$(err1)]"
done
probe_init F-settings-pkg-missing-print; bash_scenario
printf '{"packages":["%s"]}\n' "$W/no-such-package" >"$W/agent/settings.json"
pi_run --no-session -p go
record OBSERVED F.settings-pkg.missing-path.print "exit=$(cat "$W/log/exit.txt") sentinel=$(sentinel) stderr=[$(err1)]"
probe_init F-settings-ext-missing-print; bash_scenario
printf '{"extensions":["%s"]}\n' "$W/no-such-extension.ts" >"$W/agent/settings.json"
pi_run --no-session -p go
record OBSERVED F.settings-ext.missing-path.print "exit=$(cat "$W/log/exit.txt") sentinel=$(sentinel) stderr=[$(err1)]"
probe_init F-settings-pkg-no-manifest-print; bash_scenario
mkdir -p "$W/pkg"; printf '{"name":"probe-empty","version":"0.0.0"}\n' >"$W/pkg/package.json"
printf '{"packages":["%s"]}\n' "$W/pkg" >"$W/agent/settings.json"
pi_run --no-session -p go
record OBSERVED F.settings-pkg.no-extensions-in-package.print "exit=$(cat "$W/log/exit.txt") sentinel=$(sentinel) stderr=[$(err1)]"
probe_init F-project-ext-factory-throws-print; bash_scenario
mkdir -p "$W/ws/.pi/extensions" && cp "$BROKEN/factory-throws.ts" "$W/ws/.pi/extensions/broken.ts"
pi_run --no-session -p go --approve
record OBSERVED F.project-ext.factory-throws.approved.print "exit=$(cat "$W/log/exit.txt") sentinel=$(sentinel) stderr=[$(err1)]"
probe_init F-settings-pkg-factory-throws-tui; bash_scenario
mkdir -p "$W/pkg/extensions" && cp "$BROKEN/factory-throws.ts" "$W/pkg/extensions/index.ts"
printf '{"name":"probe-broken","version":"0.0.0","keywords":["pi-package"],"pi":{"extensions":["./extensions"]}}\n' >"$W/pkg/package.json"
printf '{"packages":["%s"]}\n' "$W/pkg" >"$W/agent/settings.json"
tui_case "$MARK"
record OBSERVED F.settings-pkg.factory-throws.tui "sentinel=$(sentinel) $(cat "$W/log/tui-exit.txt" 2>/dev/null || echo still-running) screen=[$(grep -i -m2 'error\|fail' "$W/log/tui-start.txt" | tr -s ' ' | cut -c1-140 | tr '\n' '|')]"

# ---------- probe 6: load blocking ----------
# Resources in every place Pi discovers them: a user settings extension, a user
# extensions dir entry, a project extension (trust-gated), plus -e.
layout() {
  mkdir -p "$W/agent/extensions/user-dir" "$W/ws/.pi/extensions/project-dir" "$W/settings-ext"
  cp "$MARK" "$W/agent/extensions/user-dir/index.ts"
  cp "$MARK" "$W/ws/.pi/extensions/project-dir/index.ts"
  cp "$MARK" "$W/settings-ext/index.ts"
  printf '{"extensions":["%s"]}\n' "$W/settings-ext" >"$W/agent/settings.json"
  mkdir -p "$W/cli-ext" && cp "$MARK" "$W/cli-ext/index.ts"
}
loaded() { jq -r 'select(.who=="load-marker" and .phase=="factory") | .file' "$W/log/events.jsonl" 2>/dev/null | sed -E 's#.*/([^/]+)/index.ts#\1#' | tr '\n' ' '; } # factory order, unsorted
blocking() { # NAME [pi args...]
  name=$1; shift
  probe_init "L-$name"; layout; scenario '{"steps":[{"text":"ok"}]}'
  pi_run --no-session -p go -e "$W/cli-ext" "$@"
  record OBSERVED "L.$name" "loaded=[$(loaded)] exit=$(cat "$W/log/exit.txt")"
}
blocking default
blocking approve --approve
blocking no-approve --no-approve
blocking no-extensions -ne
blocking no-extensions+approve -ne --approve
# project_trust veto from a CLI extension, even with --approve? (and without)
probe_init L-trust-veto; layout; scenario '{"steps":[{"text":"ok"}]}'
printf '{"extensions":["%s"],"defaultProjectTrust":"always"}\n' "$W/settings-ext" >"$W/agent/settings.json"
PI_ENV="PROBE_TRUST=no" pi_run --no-session -p go -e "$W/cli-ext" -e "$EXT/trust-veto.mjs"
record OBSERVED L.trust-veto+defaultProjectTrust=always "loaded=[$(loaded)] veto-called=$(jq -c 'select(.who=="trust-veto")' "$W/log/events.jsonl" | wc -l | tr -d ' ')"
probe_init L-trust-veto-approve; layout; scenario '{"steps":[{"text":"ok"}]}'
PI_ENV="PROBE_TRUST=no" pi_run --no-session -p go -e "$W/cli-ext" -e "$EXT/trust-veto.mjs" --approve
record OBSERVED L.trust-veto+--approve "loaded=[$(loaded)] veto-called=$(jq -c 'select(.who=="trust-veto")' "$W/log/events.jsonl" | wc -l | tr -d ' ')"
# Builtin disable in settings.
probe_init L-builtin-mcp-disabled; layout; scenario '{"steps":[{"text":"ok"}]}'
printf '{"extensions":["%s","-builtin:mcp"]}\n' "$W/settings-ext" >"$W/agent/settings.json"
pi_run --no-session -p go -e "$W/cli-ext"
record OBSERVED L.settings--builtin:mcp "loaded=[$(loaded)]"
# Agent dir relocation: PI_CODING_AGENT_DIR is the whole user layer.
probe_init L-agent-dir-elsewhere; layout; scenario '{"steps":[{"text":"ok"}]}'
mkdir -p "$W/agent2"; printf '{}\n' >"$W/agent2/settings.json"
PI_ENV="PI_CODING_AGENT_DIR=$W/agent2" pi_run --no-session -p go -e "$W/cli-ext"
record OBSERVED L.PI_CODING_AGENT_DIR-override "loaded=[$(loaded)] (the env -i base sets agent; PI_ENV re-sets it)"

# MCP: user mcp.json server that leaves a marker when its process starts.
mcp_case() { # NAME [pi args...]  (RPC, so the session lives long enough to connect)
  name=$1; shift
  probe_init "M-$name"; scenario '{"steps":[{"text":"ok"}]}'
  printf '{"mcpServers":{"probe":{"command":"/bin/sh","args":["%s","%s"]}}}\n' \
    "$PROBE_DIR/fixtures/mcp-marker.sh" "$W/mcp-started" >"$W/agent/mcp.json"
  printf '%s\n' '[{"send":{"id":"p1","type":"prompt","message":"go"},"settle":true},{"wait":4000}]' >"$W/rpc-script.json"
  # shellcheck disable=SC2046
  (cd "$W/ws" && $(pi_env) node "$PROBE_DIR/rpc-driver.mjs" "$W/rpc-script.json" "$W/log" -- "$PI_BIN" \
    --offline --provider probe --model scripted -e "$PROVIDER" --mode rpc --no-session "$@") || true
  [ -e "$W/mcp-started" ] && s=started || s=not-started
  record OBSERVED "M.$name" "mcp-server-process=$s veto-log=[$(jq -c 'select(.who=="mcp-veto")|del(.t,.who)' "$W/log/events.jsonl" 2>/dev/null | tr '\n' ' ')]"
}
mcp_case default
mcp_case no-mcp --no-mcp
mcp_case no-extensions -ne
mcp_case extension-unregister -e "$EXT/mcp-veto.mjs"
mcp_case extension-registers-/mcp -e "$EXT/mcp-takeover.mjs"
