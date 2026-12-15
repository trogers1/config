# Shared setup for dev tests that drive real tmux on a private socket.
# Source with the test name: . tests/support/dev-real-tmux.sh dev-learn
# Sets SCRATCH (an isolated, physical temp dir), SOCKET, HOME and
# XDG_STATE_HOME under SCRATCH, and puts a tmux wrapper bound to the private
# socket first on PATH. The server and SCRATCH are removed on exit.
REAL_TMUX="$(command -v tmux)"
SCRATCH="$(mktemp -d "${TMPDIR:-/tmp}/$1.XXXXXX")"
SCRATCH="$(cd "$SCRATCH" && pwd -P)"
SOCKET="$1-test-$$"
trap '"$REAL_TMUX" -L "$SOCKET" kill-server 2>/dev/null || true; rm -rf "$SCRATCH"' EXIT
unset TMUX TMUX_PANE DEV_LIFECYCLE_LOCK_FD PI_SUBAGENT_DEPTH
export HOME="$SCRATCH/home" XDG_STATE_HOME="$SCRATCH/state"
mkdir -p "$HOME" "$SCRATCH/bin"
export PATH="$SCRATCH/bin:$PATH"
printf 'set-option -g default-shell /bin/bash\n' >"$SCRATCH/tmux.conf"
printf '#!/bin/bash\nexec "%s" -L "%s" -f "%s" "$@"\n' "$REAL_TMUX" "$SOCKET" "$SCRATCH/tmux.conf" >"$SCRATCH/bin/tmux"
chmod +x "$SCRATCH/bin/tmux"
# Login shells in new panes keep the wrapper first on PATH.
printf 'export PATH=%q\n' "$PATH" >"$HOME/.bash_profile"

wait_for_file() {
    local attempt
    for attempt in {1..100}; do [ ! -f "$1" ] || return 0; sleep .05; done
    printf 'Timed out waiting for %s\n' "$1" >&2
    return 1
}
