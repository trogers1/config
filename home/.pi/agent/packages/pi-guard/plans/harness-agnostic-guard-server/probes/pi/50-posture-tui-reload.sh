#!/bin/sh
# Pi probe 5 (interactive part): does a `/posture allow` set in the TUI survive
# `/reload` and `/new`? RPC mode has no /reload command (30-*.sh sends it as a
# prompt), so this runs the real TUI in tmux.
#
# The disposable profile makes every Bash command an ASK. The model then runs
# `touch sentinel`: "ran" means the ASK auto-approved (posture allow in force),
# "absent" plus an ASK dialog on screen means it prompted.
#
# Usage: sh 50-posture-tui-reload.sh   (outside any agent sandbox)
. "$(dirname "$0")/lib.sh"
GUARD=$GUARD_PKG/extensions/guard.ts
SOCK=${TMPDIR:-/tmp}/pi-probe-tmux.sock

tui() { # NAME "KEYS1" "KEYS2" ... (each typed, then Enter; 4 s apart)
  name=$1; shift
  probe_init "T-$name"
  scenario "{\"steps\":[{\"tool\":\"bash\",\"args\":{\"command\":\"touch $W/ws/sentinel\"}},{\"text\":\"ok\"}]}"
  cat >"$W/profiles.json" <<'EOF'
{"defaultProfile":"probe-ask","profiles":{"probe-ask":{"description":"Phase 1 probe: every Bash command asks.","sandbox":false,"tools":{"bash":[{"pattern":"*","decision":"ask"}]},"readPaths":[{"pattern":"*","decision":"allow"}],"writePaths":[{"pattern":"**","decision":"allow"}]}}}
EOF
  tmux -S "$SOCK" kill-server 2>/dev/null || true
  # shellcheck disable=SC2046
  tmux -S "$SOCK" new-session -d -x 160 -y 50 -c "$W/ws" \
    $(pi_env) PI_GUARD_PROFILE_CONFIG="$W/profiles.json" ${PI_ENV:-} \
    "$PI_BIN" --offline --provider probe --model scripted -e "$PROVIDER" --no-session -e "$GUARD"
  sleep 6
  i=0
  for keys in "$@"; do
    i=$((i + 1))
    tmux -S "$SOCK" send-keys -l "$keys"
    tmux -S "$SOCK" send-keys Enter
    # A slash command's first Enter may only accept the autocomplete entry;
    # a second Enter on an empty editor is a no-op.
    case $keys in /*) sleep 1; tmux -S "$SOCK" send-keys Enter ;; esac
    sleep 4
    tmux -S "$SOCK" capture-pane -p >"$W/log/screen-$i.txt"
  done
  tmux -S "$SOCK" kill-server 2>/dev/null || true
  [ -e "$W/ws/sentinel" ] && s=ran || s=absent
  asked=$(grep -l 'Bash command permission request' "$W"/log/screen-*.txt 2>/dev/null | wc -l | tr -d ' ')
  record OBSERVED "T.$name" "sentinel=$s ask-dialog-screens=$asked"
}

tui control-no-posture "go"
tui posture-allow "/posture allow" "go"
tui posture-allow+reload "/posture allow" "/reload" "go"
tui posture-allow+new "/posture allow" "/new" "go"
PI_ENV="PI_GUARD_POSTURE=allow" tui env-allow+posture-off+reload "/posture off" "/reload" "go"
