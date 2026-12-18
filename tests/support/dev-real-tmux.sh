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
# Resolve the installed native CLI from the real HOME before isolating it.
DEV_NATIVE_BINARY="${DEV_NATIVE_BINARY:-$HOME/.local/opt/dev/bin/dev}"
export HOME="$SCRATCH/home" XDG_STATE_HOME="$SCRATCH/state"
mkdir -p "$HOME" "$SCRATCH/bin"
. "$(dirname "${BASH_SOURCE[0]}")/dev-native.sh"
export PATH="$SCRATCH/bin:$PATH"
printf 'set-option -g default-shell /bin/bash\n' >"$SCRATCH/tmux.conf"
printf '#!/bin/bash\nexec "%s" -L "%s" -f "%s" "$@"\n' "$REAL_TMUX" "$SOCKET" "$SCRATCH/tmux.conf" >"$SCRATCH/bin/tmux"
chmod +x "$SCRATCH/bin/tmux"
# Login shells in new panes keep the wrapper first on PATH.
printf 'export PATH=%q\n' "$PATH" >"$HOME/.bash_profile"

# wait_for_file FILE [ATTEMPTS]: wait up to ATTEMPTS x 50ms (default 5s).
wait_for_file() {
    local attempt
    for ((attempt = 0; attempt < ${2:-100}; attempt++)); do [ ! -f "$1" ] || return 0; sleep .05; done
    printf 'Timed out waiting for %s\n' "$1" >&2
    return 1
}

# fails_with TEXT COMMAND...: COMMAND must fail and print TEXT.
fails_with() {
    local expected="$1"
    shift
    if "$@" >"$SCRATCH/error" 2>&1; then printf 'Expected failure: %s\n' "$*" >&2; exit 1; fi
    rg -q --fixed-strings -- "$expected" "$SCRATCH/error" || { cat "$SCRATCH/error" >&2; exit 1; }
}

# The helpers below need DEV (the dev CLI under test) and ROOT (this repo).

# A Pi stand-in on PATH that records hook metadata the way Pi's dev-session
# extension does, then touches SCRATCH/<checkout name>.bound and idles, so no
# account or model is needed.
dev_test_pi_standin() {
    export DEV_TEST_SCRATCH="$SCRATCH" DEV_TEST_CLI="$DEV"
    cat >"$SCRATCH/bin/pi" <<'EOF'
#!/usr/bin/env python3
import json, os, pathlib, subprocess, time
scratch = pathlib.Path(os.environ['DEV_TEST_SCRATCH'])
name = pathlib.Path(os.getcwd()).name
transcript = scratch / f'{name}.jsonl'
transcript.write_text('{"type":"session"}\n')
subprocess.run([os.environ['DEV_TEST_CLI'], '_record-agent', 'pi'], check=True, text=True,
               input=json.dumps({'agent': 'pi', 'session_id': f'{name}-id', 'transcript_path': str(transcript)}))
(scratch / f'{name}.bound').touch()
time.sleep(300)
EOF
    chmod +x "$SCRATCH/bin/pi"
}

# ~/bin/dev like setup.sh's managed wrapper (the Pi extension runs it), and
# ~/.claude linked to this repo's Claude config (hooks run from there).
dev_test_home() {
    mkdir -p "$HOME/bin"
    printf '#!/usr/bin/env bash\nexec %q "$@"\n' "$DEV" >"$HOME/bin/dev"
    chmod +x "$HOME/bin/dev"
    ln -s "$ROOT/home/.claude" "$HOME/.claude"
}

# dev_test_sessions NAME...: open SCRATCH/NAME as dev session NAME-dev, each
# with a Pi agent window and a shell window, once its agent has bound. Sets
# server, the TMUX value for in_pane.
dev_test_sessions() {
    local name
    for name in "$@"; do
        mkdir -p "$SCRATCH/$name"
        printf '%s\n' '{"defaultAgent":"pi","agents":{"pi":"pi"},"windows":[{"name":"agent","agent":true},{"name":"shell"}]}' >"$SCRATCH/$name/devConfig.jsonc"
        "$DEV" new --no-attach "$SCRATCH/$name" >/dev/null
    done
    for name in "$@"; do wait_for_file "$SCRATCH/$name.bound"; done
    server="$(tmux display-message -p -t "$1-dev:shell" '#{socket_path},#{pid},0')"
}

# in_pane PANE COMMAND...: run COMMAND as if from PANE.
in_pane() { local pane="$1"; shift; TMUX="$server" TMUX_PANE="$pane" "$@"; }
pane() { tmux display-message -p -t "$1" '#{pane_id}'; }
