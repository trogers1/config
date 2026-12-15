#!/usr/bin/env bash
# Public dev CLI with real tmux on a private socket. A Pi stand-in records
# launch arguments and supplies hook metadata so no account or model is needed.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
REAL_TMUX="$(command -v tmux)"
SCRATCH="$(mktemp -d "${TMPDIR:-/tmp}/dev-learn.XXXXXX")"
SCRATCH="$(cd "$SCRATCH" && pwd -P)"
SOCKET="dev-learn-test-$$"
trap '"$REAL_TMUX" -L "$SOCKET" kill-server 2>/dev/null || true; rm -rf "$SCRATCH"' EXIT
unset TMUX TMUX_PANE DEV_LIFECYCLE_LOCK_FD PI_SUBAGENT_DEPTH
CONFIG="$SCRATCH/config"
DEV="$CONFIG/tmux_and_worktrees/bin/dev"
export HOME="$SCRATCH/home" XDG_STATE_HOME="$SCRATCH/state" DEV_TEST_SCRATCH="$SCRATCH" DEV_TEST_CLI="$DEV"
mkdir -p "$HOME" "$SCRATCH/bin" "$SCRATCH/source" "$CONFIG"
# Run the real launcher from an isolated config repo so it can create real
# branches/worktrees without mutating the checkout running the test.
cp -R "$ROOT/tmux_and_worktrees" "$CONFIG/"
git -C "$CONFIG" init -q
export PATH="$SCRATCH/bin:$PATH"
printf 'set-option -g default-shell /bin/bash\n' >"$SCRATCH/tmux.conf"
printf '#!/bin/bash\nexec "%s" -L "%s" -f "%s" "$@"\n' "$REAL_TMUX" "$SOCKET" "$SCRATCH/tmux.conf" >"$SCRATCH/bin/tmux"
printf 'export PATH=%q\n' "$PATH" >"$HOME/.bash_profile"
printf '%s\n' '{"defaultAgent":"pi","agents":{"pi":"pi"},"windows":[{"name":"agent","agent":true},{"name":"shell"}]}' >"$SCRATCH/source/devConfig.jsonc"
cp "$SCRATCH/source/devConfig.jsonc" "$CONFIG/devConfig.jsonc"
git -C "$CONFIG" add devConfig.jsonc
git -C "$CONFIG" -c user.name=Test -c user.email=test@example.com commit -qm 'Test config'
cat >"$SCRATCH/bin/pi" <<'EOF'
#!/usr/bin/env python3
import json, os, pathlib, subprocess, sys, time
scratch = pathlib.Path(os.environ['DEV_TEST_SCRATCH'])
if len(sys.argv) == 1:
    checkout = pathlib.Path.cwd().name
    subprocess.run([os.environ['DEV_TEST_CLI'], '_record-agent', 'pi'], check=True,
                   input=json.dumps({'agent': 'pi', 'session_id': f'{checkout}-id',
                                     'transcript_path': str(scratch / f'{checkout} chat.jsonl')}), text=True)
    (scratch / f'bound-{checkout}').touch()
else:
    response = scratch / 'launched.tmp'
    assert len(sys.argv) == 2 and sys.argv[1].startswith('@'), sys.argv
    prompt = pathlib.Path(sys.argv[1][1:]).read_text()
    response.write_text(json.dumps({'cwd': os.getcwd(), 'prompt': prompt}))
    response.rename(scratch / 'launched.json')
time.sleep(60)
EOF
# A Claude stand-in that never records, like a pane where Claude was not started.
printf '#!/bin/sh\nexec sleep 60\n' >"$SCRATCH/bin/claude"
chmod +x "$SCRATCH/bin/tmux" "$SCRATCH/bin/pi" "$SCRATCH/bin/claude"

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
wait_for_file "$SCRATCH/bound-source"
registry="$XDG_STATE_HOME/dev/sessions.json"
source_pane="$(tmux display-message -p -t source-dev:shell '#{pane_id}')"
agent_pane="$(tmux display-message -p -t source-dev:agent '#{pane_id}')"
source_server="$(tmux display-message -p -t "$source_pane" '#{socket_path},#{pid},0')"
learn_from_source() { TMUX="$source_server" TMUX_PANE="$source_pane" "$DEV" learn; }
# A fork, compact or new chat in the same agent pane records a new transcript.
# Recording it twice must not repeat it, and the first must stay findable.
later="$SCRATCH/later chat.jsonl"
printf '%s\n' '{"type":"session","id":"later-id"}' >"$later"
record_later() {
    printf '%s' "{\"agent\":\"pi\",\"session_id\":\"later-id\",\"transcript_path\":\"$later\"}" |
        TMUX="$source_server" TMUX_PANE="$agent_pane" "$DEV" _record-agent pi
}
record_later
record_later
cp "$registry" "$SCRATCH/before.registry"
mv "$later" "$SCRATCH/moved.jsonl"
if learn_from_source >"$SCRATCH/error" 2>&1; then printf 'Expected missing transcript to fail\n' >&2; exit 1; fi
rg -q 'No readable saved transcript' "$SCRATCH/error"
mv "$SCRATCH/moved.jsonl" "$later"
result="$(learn_from_source)"
[[ "$result" == 'Started learn/source-'*'Open it with dev switch.' ]]
tmux has-session -t '=source-dev'
wait_for_file "$SCRATCH/launched.json"
python3 - "$SCRATCH/launched.json" "$CONFIG" "$SCRATCH/source" "$transcript" "$later" <<'PY'
import json, pathlib, subprocess, sys
file, config, source, transcript, later = sys.argv[1:]
launch = json.loads(pathlib.Path(file).read_text())
branch = subprocess.check_output(['git', '-C', launch['cwd'], 'branch', '--show-current'], text=True).strip()
assert branch.startswith('learn/source-'), branch
assert pathlib.Path(launch['cwd']) == pathlib.Path(config + '-worktrees') / branch, launch
separator = 'Handoff metadata: '
prompt = launch['prompt']
assert '~/.agents/skills/session-retrospective/SKILL.md' in prompt, launch
assert 'do not send this transcript content' not in prompt, launch
assert json.loads(prompt.split(separator, 1)[1]) == {
    'agent': 'pi', 'session_id': 'later-id', 'source_worktree': source, 'transcript_path': later,
    'earlier_transcript_paths': [transcript],
}, launch
PY
rm "$SCRATCH/launched.json"
result="$("$DEV" learn --session-file "$transcript")"
[[ "$result" == 'Started learn/transcript-'*'Open it with dev switch.' ]]
wait_for_file "$SCRATCH/launched.json"
python3 - "$SCRATCH/launched.json" "$transcript" <<'PY'
import json, pathlib, sys
file, transcript = sys.argv[1:]
launch = json.loads(pathlib.Path(file).read_text())
assert json.loads(launch['prompt'].split('Handoff metadata: ', 1)[1]) == {'transcript_path': transcript}, launch
PY
cmp "$SCRATCH/before.jsonl" "$transcript"
# The managed inventory used by dev switch sees both worktrees from the
# source pane's checkout, and registering them does not change the source.
(cd "$SCRATCH/source" && "$DEV" --list) >"$SCRATCH/inventory"
rg -q 'learn/source-' "$SCRATCH/inventory"
rg -q 'learn/transcript-' "$SCRATCH/inventory"
python3 - "$SCRATCH/before.registry" "$registry" "$SCRATCH/source" <<'PY'
import json, pathlib, sys
before, after, source = sys.argv[1:]
previous, current = [json.loads(pathlib.Path(file).read_text())['sessions'] for file in (before, after)]
assert previous[source] == current[source]
assert {r['branch'].split('-')[0] for p, r in current.items() if p != source} == {'learn/source', 'learn/transcript'}
PY
# A session created for Claude whose agent pane runs Pi instead learns from
# Pi's transcript.
mkdir "$SCRATCH/mixed"
printf '%s\n' '{"defaultAgent":"pi","agents":{"pi":"pi","claude":"claude"},"windows":[{"name":"agent","agent":true},{"name":"shell"}]}' >"$SCRATCH/mixed/devConfig.jsonc"
printf '%s\n' '{"type":"session","id":"mixed-id"}' >"$SCRATCH/mixed chat.jsonl"
"$DEV" new --no-attach --agent claude "$SCRATCH/mixed" >/dev/null
mixed_agent="$(tmux display-message -p -t mixed-dev:agent '#{pane_id}')"
tmux send-keys -t "$mixed_agent" C-c
tmux send-keys -t "$mixed_agent" pi Enter
wait_for_file "$SCRATCH/bound-mixed"
mixed_pane="$(tmux display-message -p -t mixed-dev:shell '#{pane_id}')"
rm "$SCRATCH/launched.json"
result="$(TMUX="$source_server" TMUX_PANE="$mixed_pane" "$DEV" learn)"
[[ "$result" == 'Started learn/mixed-'*'Open it with dev switch.' ]]
wait_for_file "$SCRATCH/launched.json"
python3 - "$SCRATCH/launched.json" "$SCRATCH/mixed" "$SCRATCH/mixed chat.jsonl" <<'PY'
import json, pathlib, sys
file, source, transcript = sys.argv[1:]
launch = json.loads(pathlib.Path(file).read_text())
assert json.loads(launch['prompt'].split('Handoff metadata: ', 1)[1]) == {
    'agent': 'pi', 'session_id': 'mixed-id', 'source_worktree': source, 'transcript_path': transcript,
    'earlier_transcript_paths': [],
}, launch
PY
printf 'real tmux dev learn tests passed\n'
