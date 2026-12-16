#!/usr/bin/env bash
# Public dev rename CLI with real tmux on a private socket and real dev
# sessions, including save (session gone, record kept) and resume-all. A Pi
# stand-in supplies hook metadata so no account or model is needed. Agent
# title sync runs the configured Claude hook with Claude's hook input, and the
# real Pi extension in an SDK session with Pi's faux provider. The picker's
# Ctrl+X rename is driven through real fzf in dev-bindings.tmux.test.py.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
. "$ROOT/tests/support/dev-real-tmux.sh" dev-rename
DEV="$ROOT/tmux_and_worktrees/bin/dev"
dev_test_pi_standin
dev_test_home
sessions() { tmux list-sessions -F '#S' | sort | paste -sd, -; }
expect_sessions() { [ "$(sessions)" = "$1" ] || { printf 'Expected sessions %s, got %s\n' "$1" "$(sessions)" >&2; exit 1; }; }

fails_with 'Run dev rename inside a dev session, or pass --path PATH' "$DEV" rename anything

dev_test_sessions alpha beta
tmux new-session -d -s unrelated
alpha="$(pane alpha-dev:shell)"
beta="$(pane beta-dev:shell)"
rename() { in_pane "$alpha" "$DEV" rename "$@"; }

fails_with "Invalid session name 'ADR.493'" rename ADR.493
fails_with "Invalid session name ' padded'" rename ' padded'
fails_with "'manager' is reserved by dev message" rename manager
# tmux would read these as an option or a $session, %pane or =exact target.
fails_with "Invalid session name '-x': don't start a name with" rename -- -x
fails_with "Invalid session name '%1': don't start a name with" rename %1
fails_with "Invalid session name '\$1': don't start a name with" rename '$1'
fails_with "Invalid session name '=alpha-dev': don't start a name with" rename =alpha-dev
# Names follow dev message's character rules (UTF-8 bytes for U+202E: bash 3.2 has no \u).
fails_with 'it contains U+202E' rename $'ADR\xe2\x80\xae493'
fails_with "'beta-dev' is already the name of the dev session at $SCRATCH/beta" rename beta-dev
fails_with "tmux session name 'unrelated' is already in use" rename unrelated
fails_with "tmux session 'unrelated' is not a dev session" in_pane "$(pane unrelated:)" "$DEV" rename x
fails_with "No open or saved dev session for $SCRATCH/nowhere" "$DEV" rename --path "$SCRATCH/nowhere" x
expect_sessions 'alpha-dev,beta-dev,unrelated'

# Sessions are addressed by exact name: a name that is a prefix of another
# session's is free, and $ and % mid-name are ordinary characters.
tmux new-session -d -s 'a$b%c-longer'
[ "$(rename 'a$b%c')" = 'Renamed alpha-dev to a$b%c' ]
[ "$(tmux show-environment -t '=a$b%c' DTREE_WORKTREE_PATH)" = "DTREE_WORKTREE_PATH=$SCRATCH/alpha" ]
[ "$(rename alpha-dev)" = 'Renamed a$b%c to alpha-dev' ]
tmux kill-session -t '=a$b%c-longer'
expect_sessions 'alpha-dev,beta-dev,unrelated'

# Without --path, the current session is renamed; other commands find it by its new name.
[ "$(rename ADR-493)" = 'Renamed alpha-dev to ADR-493' ]
[ "$(rename ADR-493)" = 'Already named ADR-493' ]
expect_sessions 'ADR-493,beta-dev,unrelated'
in_pane "$beta" "$DEV" message ADR-493 hello | rg -q --fixed-strings 'Sent to ADR-493'

# A saved session (registered, not running) is renamed by --path, and
# resume-all restores it under the new name. A live name cannot be reused.
tmux kill-session -t =ADR-493
fails_with "'beta-dev' is already the name of the dev session at $SCRATCH/beta" "$DEV" rename --path "$SCRATCH/alpha" beta-dev
[ "$("$DEV" rename --path "$SCRATCH/alpha" ADR-500)" = 'Renamed ADR-493 to ADR-500' ]
fails_with "'ADR-500' is already the name of the dev session at $SCRATCH/alpha" in_pane "$beta" "$DEV" rename ADR-500
"$DEV" resume-all >/dev/null
expect_sessions 'ADR-500,beta-dev,unrelated'
[ "$(tmux show-environment -t =ADR-500 DTREE_WORKTREE_PATH)" = "DTREE_WORKTREE_PATH=$SCRATCH/alpha" ]

# Claude: the configured SessionStart and UserPromptSubmit hook keeps the
# session title and the dev name in sync, with the dev name as the source of
# truth. Hook input and output follow https://code.claude.com/docs/en/hooks;
# Claude may not apply a SessionStart sessionTitle, so only a prompt records it.
hook="$(python3 -c '
import json, sys
settings = json.load(open(sys.argv[1]))
found = {event: [h["command"] for group in settings["hooks"][event] for h in group["hooks"] if "/dev-title.sh" in h["command"]]
         for event in ("SessionStart", "UserPromptSubmit")}
assert all(len(commands) == 1 for commands in found.values()) and len(set(sum(found.values(), []))) == 1, found
print(found["SessionStart"][0])' "$ROOT/home/.claude/settings.json")"
alpha_agent="$(pane ADR-500:agent)"
# claude EVENT SESSION_ID [TITLE] [AGENT_ID]: run the hook as Claude would.
claude() {
    python3 -c '
import json, sys
event, session_id, title, agent_id = sys.argv[1:]
payload = {"hook_event_name": event, "session_id": session_id, "source": "startup"}
if title: payload["session_title"] = title
if agent_id: payload["agent_id"] = agent_id
print(json.dumps(payload))' "$1" "$2" "${3:-}" "${4:-}" | in_pane "$alpha_agent" bash -c "$hook"
}
sets_title() {
    local expected="$1"; shift
    "$@" >"$SCRATCH/hook"
    python3 -c '
import json, sys
out = json.load(open(sys.argv[1]))
assert out["hookSpecificOutput"]["sessionTitle"] == sys.argv[2], out
assert out["hookSpecificOutput"]["hookEventName"] == sys.argv[3], out' "$SCRATCH/hook" "$expected" "$2" ||
        { cat "$SCRATCH/hook" >&2; exit 1; }
}
silent() { [ -z "$("$@")" ] || { printf 'Expected no hook output: %s\n' "$*" >&2; exit 1; }; }
# The last hook output showed this message to the user.
showed() {
    [ "$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["systemMessage"])' "$SCRATCH/hook")" = "$1" ] ||
        { cat "$SCRATCH/hook" >&2; exit 1; }
}

# A new conversation is titled after the dev session; once synced, nothing to do.
sets_title ADR-500 claude SessionStart c1
silent claude UserPromptSubmit c1 ADR-500
# /rename renames the dev session; tmux-unsafe characters become '-'.
sets_title 'ADR 600 v1-2' claude UserPromptSubmit c1 'ADR 600 v1.2'
showed 'Renamed dev session ADR-500 to ADR 600 v1-2 from the agent title'
expect_sessions 'ADR 600 v1-2,beta-dev,unrelated'
silent claude UserPromptSubmit c1 'ADR 600 v1-2'
claude UserPromptSubmit c1 'ADR-601' >"$SCRATCH/hook"
showed 'Renamed dev session ADR 600 v1-2 to ADR-601 from the agent title'
[ "$(python3 -c 'import json,sys; print(sorted(json.load(open(sys.argv[1]))))' "$SCRATCH/hook")" = "['systemMessage']" ]
expect_sessions 'ADR-601,beta-dev,unrelated'
# dev rename reaches Claude on its next prompt.
"$DEV" rename --path "$SCRATCH/alpha" ADR-602 >/dev/null
sets_title ADR-602 claude UserPromptSubmit c1 ADR-601
# A name dev rejects is undone, with the reason shown to the user.
sets_title ADR-602 claude UserPromptSubmit c1 beta-dev
showed "Kept dev session name ADR-602: 'beta-dev' is already the name of the dev session at $SCRATCH/beta"
# A title tmux would misread as a target is undone the same way.
sets_title ADR-602 claude UserPromptSubmit c1 '%1'
showed "Kept dev session name ADR-602: Invalid session name '%1': don't start a name with any of - \$ % @ ="
# A /rename made just before exiting Claude survives the resume: SessionStart
# proposes nothing, then the first prompt renames and saves it, so it is the
# name resume-all restores.
silent claude SessionStart c1 'renamed offline'
expect_sessions 'ADR-602,beta-dev,unrelated'
claude UserPromptSubmit c1 'renamed offline' >"$SCRATCH/hook"
showed 'Renamed dev session ADR-602 to renamed offline from the agent title'
rm "$SCRATCH/alpha.bound"
tmux kill-session -t '=renamed offline'
"$DEV" resume-all >/dev/null
wait_for_file "$SCRATCH/alpha.bound"
expect_sessions 'beta-dev,renamed offline,unrelated'
"$DEV" rename --path "$SCRATCH/alpha" ADR-602 >/dev/null
alpha_agent="$(pane ADR-602:agent)"
expect_sessions 'ADR-602,beta-dev,unrelated'
# A resumed conversation's own title doesn't rename the session; subagents never sync.
sets_title ADR-602 claude SessionStart c2 'old chat'
silent claude UserPromptSubmit c2 'old chat' worker
# SessionStart recorded nothing, so if Claude didn't apply its title, the
# first prompt still reads 'old chat' as the conversation's own title.
sets_title ADR-602 claude UserPromptSubmit c2 'old chat'
expect_sessions 'ADR-602,beta-dev,unrelated'

# Pi: the real extension titles the session after the dev name on start,
# /name renames the dev session, and dev rename reaches Pi on its next prompt.
in_pane "$(pane beta-dev:agent)" node "$ROOT/tests/support/pi-dev-title.mjs" 'pi named' ADR-700 >"$SCRATCH/pi"
[ "$(cat "$SCRATCH/pi")" = '{"started":"beta-dev","afterPiName":"pi named","beforePrompt":"pi named","afterPrompt":"ADR-700"}' ] ||
    { cat "$SCRATCH/pi" >&2; exit 1; }
expect_sessions 'ADR-602,ADR-700,unrelated'

# Sessions are looked up by exact name: dev new still picks gamma-dev while
# gamma-dev-x is open (a prefix match would make it choose another name).
tmux new-session -d -s gamma-dev-x
dev_test_sessions gamma
tmux has-session -t =gamma-dev
printf 'real tmux dev rename tests passed\n'
