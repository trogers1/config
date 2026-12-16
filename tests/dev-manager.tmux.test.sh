#!/usr/bin/env bash
# Public dev manager CLI with real tmux on a private socket and real dev
# sessions. A Pi stand-in supplies hook metadata so no account or model is
# needed. The picker is checked through its view pipeline (inventory, format,
# print view) on the same tmux server; the Ctrl+F binding itself is driven
# through real fzf in dev-picker.fzf.test.py.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
. "$ROOT/tests/support/dev-real-tmux.sh" dev-manager
unset DEV_PICKER_DIR
DEV="$ROOT/tmux_and_worktrees/bin/dev"
LIB="$ROOT/tmux_and_worktrees/bin/lib"
dev_test_pi_standin
dev_test_home  # The Pi subagent check runs the real dev-session extension.
# Line N of a file must equal the expected text exactly.
line_is() {
    local actual
    actual="$(sed -n "$2p" "$1")"
    [ "$actual" = "$3" ] || { printf 'Line %s of %s: expected %q, got %q\n' "$2" "$1" "$3" "$actual" >&2; cat "$1" >&2; exit 1; }
}

fails_with 'from a pane in the manager dev session' "$DEV" manager status

# early opens first, so the manager's group only leads when it has a question.
dev_test_sessions early boss alpha beta
boss="$(pane boss-dev:shell)"
early="$(pane early-dev:shell)"
alpha="$(pane alpha-dev:shell)"
alpha_agent="$(pane alpha-dev:agent)"
manage() { in_pane "$boss" "$DEV" manager "$@"; }

fails_with 'is not a manager' manage status
fails_with 'Name at least one child' manage
fails_with "No registered dev sessions with name 'nope'" manage --session nope
fails_with 'cannot manage itself' manage --session boss-dev
[ ! -e "$XDG_STATE_HOME/dev/managers.json" ]
[ ! -e "$XDG_STATE_HOME/dev/managers" ]

manage --session alpha-dev >"$SCRATCH/status"
state_file="$XDG_STATE_HOME/dev/managers/boss-dev/state.md"
rg -q --fixed-strings "State file: $state_file" "$SCRATCH/status"
rg -q '^# Manager state: boss-dev' "$state_file"
[ "$(python3 -c 'import os, sys; print(oct(os.stat(sys.argv[1]).st_mode & 0o777))' "$state_file")" = 0o600 ]
rg -q "^  alpha-dev	idle	pi	no branch	$SCRATCH/alpha	alpha-id\$" "$SCRATCH/status" || { cat "$SCRATCH/status" >&2; exit 1; }
fails_with 'already a manager' manage --session beta-dev
fails_with 'already managed here' manage add --session alpha-dev
# A child can't become a manager, and the refusal leaves no state file behind.
fails_with 'alpha-dev is managed by' in_pane "$alpha" "$DEV" manager --session beta-dev
[ ! -e "$XDG_STATE_HOME/dev/managers/alpha-dev" ]
fails_with 'already managed by' in_pane "$early" "$DEV" manager --session alpha-dev
fails_with 'managers cannot manage other managers' in_pane "$early" "$DEV" manager --session boss-dev

# Names are the live tmux names shown in dev switch, even after a rename the
# registry hasn't recorded; the old name no longer matches.
tmux rename-session -t =beta-dev beta-renamed
fails_with "No registered dev sessions with name 'beta-dev'" manage add --session beta-dev
manage add --session beta-renamed >"$SCRATCH/status"
rg -q '^  beta-renamed	idle' "$SCRATCH/status"

# Activity comes from the hook markers, keyed by the live session.
in_pane "$alpha_agent" "$DEV" _question start "$$"
tmux rename-session -t =alpha-dev alpha-renamed
manage status >"$SCRATCH/status"
rg -q '^  alpha-renamed	question' "$SCRATCH/status"
# Agents run status inside a kernel sandbox that can't signal the agent
# processes in other panes; their markers must still count as live there.
if command -v sandbox-exec >/dev/null; then
    beta_agent="$(pane beta-renamed:agent)"
    beta_pid="$(tmux display-message -p -t beta-renamed:agent '#{pane_pid}')"
    in_pane "$beta_agent" "$DEV" _working start "$beta_pid"
    in_pane "$boss" sandbox-exec -p '(version 1)(allow default)(deny signal (target others))' "$DEV" manager status >"$SCRATCH/status"
    rg -q '^  beta-renamed	working' "$SCRATCH/status" || { cat "$SCRATCH/status" >&2; exit 1; }
    in_pane "$beta_agent" "$DEV" _working end "$beta_pid"
else
    printf 'SKIP: sandboxed status (EPERM) check needs sandbox-exec (macOS)\n'
fi

# A Pi subagent runs in its own pane of the session while the parent waits;
# its turn keeps the session working, and ending it leaves the session idle.
# (tests/support/pi-dev-working.mjs holds the turn open until released.)
subagent="$(tmux split-window -d -P -F '#{pane_id}' -t beta-renamed:agent 'sleep 600')"
(in_pane "$subagent" env PI_SUBAGENT_DEPTH=1 node "$ROOT/tests/support/pi-dev-working.mjs" \
    "$SCRATCH/turn.started" "$SCRATCH/turn.release" >"$SCRATCH/turn.log" 2>&1; printf '%s' $? >"$SCRATCH/turn.done") &
wait_for_file "$SCRATCH/turn.started" 300 || { cat "$SCRATCH/turn.log" >&2; exit 1; }
manage status >"$SCRATCH/status"
rg -q '^  beta-renamed	working' "$SCRATCH/status" || { cat "$SCRATCH/status" "$SCRATCH/turn.log" >&2; exit 1; }
: >"$SCRATCH/turn.release"
wait_for_file "$SCRATCH/turn.done" 300
[ "$(cat "$SCRATCH/turn.done")" = 0 ] || { cat "$SCRATCH/turn.log" >&2; exit 1; }
manage status >"$SCRATCH/status"
rg -q '^  beta-renamed	idle' "$SCRATCH/status" || { cat "$SCRATCH/status" >&2; exit 1; }
tmux kill-pane -t "$subagent"

# Picker view: the manager is marked, its children follow it, and a question
# lifts the whole group above early. Folding hides quiet children only.
mkdir -p "$SCRATCH/picker"
view() {
    in_pane "$boss" bash -euc '
        . "$1/tmux_worktree.sh"; . "$1/dev_inventory.sh"
        tmux_worktree_inventory open >"$2/open.raw"
        python3 "$1/dev_picker_format.py" "$2/open.raw" o >"$2/open"
        tmux_worktree_picker_print_view "$3" "$2/open" | sed -E "s/\x1b\[[0-9;]*m//g" | cut -f2- | sed -E "1d; s/ {2,}/|/g" | cut -d"|" -f1-3
        tmux_worktree_picker_header "$3"
    ' view "$LIB" "$SCRATCH/picker" "$1" >"$SCRATCH/view"
}
view open
line_is "$SCRATCH/view" 1 '◆ open|boss-dev|-'
line_is "$SCRATCH/view" 2 '└ ? open|alpha-renamed|-'
line_is "$SCRATCH/view" 3 '└ open|beta-renamed|-'
line_is "$SCRATCH/view" 4 'open|early-dev|-'
rg -q 'Ctrl\+F: fold managed sessions' "$SCRATCH/view"
touch "$SCRATCH/picker/folded"
DEV_PICKER_DIR="$SCRATCH/picker" view open
line_is "$SCRATCH/view" 2 '└ ? open|alpha-renamed|-'
line_is "$SCRATCH/view" 3 'open|early-dev|-'
rg -q 'Ctrl\+F: show managed sessions' "$SCRATCH/view"

# A child pinned without its manager is not grouped, so pins views never show
# an orphaned child and folding can't hide it.
python3 "$LIB/dev_picker_pins.py" "$SCRATCH/beta" >/dev/null
view open
line_is "$SCRATCH/view" 3 '★ open|beta-renamed|-'
DEV_PICKER_DIR="$SCRATCH/picker" view open-pins
line_is "$SCRATCH/view" 1 '★ open|beta-renamed|-'
python3 "$LIB/dev_picker_pins.py" "$SCRATCH/beta" >/dev/null
rm "$SCRATCH/picker/folded"

# Pinning only the manager keeps its unpinned children grouped under it; the
# pins view shows the manager alone.
python3 "$LIB/dev_picker_pins.py" "$SCRATCH/boss" >/dev/null
view open
line_is "$SCRATCH/view" 1 '◆ ★ open|boss-dev|-'
line_is "$SCRATCH/view" 2 '└ ? open|alpha-renamed|-'
line_is "$SCRATCH/view" 3 '└ open|beta-renamed|-'
line_is "$SCRATCH/view" 4 'open|early-dev|-'
DEV_PICKER_DIR="$SCRATCH/picker" view open-pins
line_is "$SCRATCH/view" 1 '◆ ★ open|boss-dev|-'
line_is "$SCRATCH/view" 2 'OPEN sessions | Ctrl+A: show ALL | Ctrl+R: refresh | Ctrl+X: actions | Esc: cancel'
python3 "$LIB/dev_picker_pins.py" "$SCRATCH/boss" >/dev/null
in_pane "$alpha_agent" "$DEV" _question end "$$"

fails_with 'remove them with dev manager remove before dev manager stop' manage stop

# A closed child stays listed until removed by path.
(cd "$SCRATCH/beta" && in_pane "$(pane beta-renamed:shell)" "$DEV" close >/dev/null)
manage status >"$SCRATCH/status"
rg -q --fixed-strings "  $SCRATCH/beta	closed" "$SCRATCH/status"
manage remove --path "$SCRATCH/beta" --session alpha-renamed --session alpha-renamed >"$SCRATCH/status"
rg -q '^  none$' "$SCRATCH/status"
fails_with 'is not managed by boss-dev' manage remove --session alpha-renamed

# Stopping keeps the state file; managing again under the same name reuses it.
printf 'notes kept\n' >>"$state_file"
fails_with 'is a registered dev session' "$DEV" manager stop --manager-path "$SCRATCH/boss"
manage stop >"$SCRATCH/status"
rg -q 'no longer a manager' "$SCRATCH/status"
manage --session alpha-renamed >/dev/null
rg -q 'notes kept' "$state_file"

# The state file must stay a regular file the user owns.
mv "$state_file" "$SCRATCH/state-aside.md"
ln -s "$SCRATCH/state-aside.md" "$state_file"
fails_with 'without symlinks' manage status
rm "$state_file"
mv "$SCRATCH/state-aside.md" "$state_file"

# A manager whose checkout was closed is cleaned up by path from anywhere.
(cd "$SCRATCH/boss" && in_pane "$boss" "$DEV" close >/dev/null)
"$DEV" manager remove --manager-path "$SCRATCH/boss" --session alpha-renamed | rg -q '0 remain'
"$DEV" manager stop --manager-path "$SCRATCH/boss" | rg -q 'no longer a manager'
rg -q '"managers": \{\}' "$XDG_STATE_HOME/dev/managers.json"

# Hand-edited membership is validated: a boolean version and a state file
# outside dev state are both rejected before anything is used.
managers="$XDG_STATE_HOME/dev/managers.json"
printf '{"version": true, "managers": {}}\n' >"$managers"
fails_with 'Invalid manager schema' "$DEV" manager stop --manager-path "$SCRATCH/boss"
printf '{"version": 1, "managers": {"%s": {"children": [], "state_file": "%s"}}}\n' "$SCRATCH/boss" "$HOME/.ssh/config" >"$managers"
fails_with 'Manager state file must be' "$DEV" manager stop --manager-path "$SCRATCH/boss"
printf 'real tmux dev manager tests passed\n'
