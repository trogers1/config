#!/usr/bin/env bash
# Public dev CLI with real tmux on a private socket. A Pi stand-in records
# launch arguments and supplies hook metadata so no account or model is needed.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DEV="$ROOT/tmux_and_worktrees/bin/dev"
REAL_TMUX="$(command -v tmux)"
SCRATCH="$(mktemp -d "${TMPDIR:-/tmp}/dev-learn.XXXXXX")"
SCRATCH="$(cd "$SCRATCH" && pwd -P)"
SOCKET="dev-learn-test-$$"
trap '"$REAL_TMUX" -L "$SOCKET" kill-server 2>/dev/null || true; rm -rf "$SCRATCH"' EXIT
unset TMUX TMUX_PANE DEV_LIFECYCLE_LOCK_FD PI_SUBAGENT_DEPTH
export HOME="$SCRATCH/home" XDG_STATE_HOME="$SCRATCH/state" DEV_TEST_SCRATCH="$SCRATCH" DEV_TEST_CLI="$DEV"
mkdir -p "$HOME" "$SCRATCH/bin" "$SCRATCH/source"
export PATH="$SCRATCH/bin:$PATH"
printf 'set-option -g default-shell /bin/bash\n' >"$SCRATCH/tmux.conf"
printf '#!/bin/bash\nexec "%s" -L "%s" -f "%s" "$@"\n' "$REAL_TMUX" "$SOCKET" "$SCRATCH/tmux.conf" >"$SCRATCH/bin/tmux"
printf 'export PATH=%q\n' "$PATH" >"$HOME/.bash_profile"
printf '%s\n' '{"defaultAgent":"pi","agents":{"pi":"pi"},"windows":[{"name":"agent","agent":true},{"name":"shell"}]}' >"$SCRATCH/source/devConfig.jsonc"
cat >"$SCRATCH/bin/pi" <<'EOF'
#!/usr/bin/env python3
import json, os, pathlib, subprocess, sys, time
scratch = pathlib.Path(os.environ['DEV_TEST_SCRATCH'])
if len(sys.argv) == 1:
    subprocess.run([os.environ['DEV_TEST_CLI'], '_record-agent', 'pi'], check=True,
                   input=json.dumps({'agent': 'pi', 'session_id': 'source-id',
                                     'transcript_path': str(scratch / 'source chat.jsonl')}), text=True)
    (scratch / 'bound').touch()
else:
    response = scratch / 'launched.tmp'
    response.write_text(json.dumps({'cwd': os.getcwd(), 'args': sys.argv[1:]}))
    response.rename(scratch / 'launched.json')
time.sleep(60)
EOF
chmod +x "$SCRATCH/bin/tmux" "$SCRATCH/bin/pi"

if "$DEV" learn >"$SCRATCH/error" 2>&1; then printf 'Expected learn outside tmux to fail\n' >&2; exit 1; fi
rg -q 'from a pane in the source dev session' "$SCRATCH/error"
transcript="$SCRATCH/source chat.jsonl"
printf '%s\n' '{"type":"session","id":"source-id","marker":"do not send this transcript content"}' >"$transcript"
cp "$transcript" "$SCRATCH/before.jsonl"
"$DEV" new --no-attach "$SCRATCH/source" >/dev/null
wait_for_file() {
    local attempt
    for attempt in {1..100}; do [ ! -f "$1" ] || return 0; sleep .05; done
    printf 'Timed out waiting for %s\n' "$1" >&2
    return 1
}
wait_for_file "$SCRATCH/bound"
registry="$XDG_STATE_HOME/dev/sessions.json"
cp "$registry" "$SCRATCH/before.registry"
source_pane="$(tmux display-message -p -t source-dev:shell '#{pane_id}')"
source_server="$(tmux display-message -p -t "$source_pane" '#{socket_path},#{pid},0')"
learn_from_source() { TMUX="$source_server" TMUX_PANE="$source_pane" "$DEV" learn; }
mv "$transcript" "$SCRATCH/moved.jsonl"
if learn_from_source >"$SCRATCH/error" 2>&1; then printf 'Expected missing transcript to fail\n' >&2; exit 1; fi
rg -q 'No readable saved transcript' "$SCRATCH/error"
mv "$SCRATCH/moved.jsonl" "$transcript"
result="$(learn_from_source)"
name="${result#Started }"
name="${name%%.*}"
tmux has-session -t "=$name"
tmux has-session -t '=source-dev'
wait_for_file "$SCRATCH/launched.json"
python3 - "$SCRATCH/launched.json" "$ROOT" "$SCRATCH/source" "$transcript" <<'PY'
import json, pathlib, sys
file, root, source, transcript = sys.argv[1:]
launch = json.loads(pathlib.Path(file).read_text())
assert launch['cwd'] == root, launch
separator = 'Handoff metadata: '
assert len(launch['args']) == 2 and launch['args'][0] == '--', launch
prompt = launch['args'][1]
assert prompt.startswith('/skill:session-retrospective '), launch
assert 'do not send this transcript content' not in prompt, launch
assert json.loads(prompt.split(separator, 1)[1]) == {
    'agent': 'pi', 'session_id': 'source-id', 'source_worktree': source, 'transcript_path': transcript,
}, launch
PY
rm "$SCRATCH/launched.json"
result="$("$DEV" learn --session-file "$transcript")"
[[ "$result" == *'tmux attach-session'* ]]
wait_for_file "$SCRATCH/launched.json"
python3 - "$SCRATCH/launched.json" "$transcript" <<'PY'
import json, pathlib, sys
file, transcript = sys.argv[1:]
launch = json.loads(pathlib.Path(file).read_text())
assert json.loads(launch['args'][1].split('Handoff metadata: ', 1)[1]) == {'transcript_path': transcript}, launch
PY
cmp "$SCRATCH/before.jsonl" "$transcript"
cmp "$SCRATCH/before.registry" "$registry"
printf 'real tmux dev learn tests passed\n'
