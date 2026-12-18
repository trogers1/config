#!/usr/bin/env bash
# Invoked with `exec` by the Claude hook so PPID is the long-lived Claude
# process, not the temporary command shell. Pass hook metadata on stdin;
# never log the payload or put prompts and tool output in argv.
set -euo pipefail
[ -n "${TMUX:-}" ] && [ -n "${TMUX_PANE:-}" ] || exit 0
HOOK_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
. "$HOOK_DIR/hook-input.sh"
hook_add_homebrew_to_path
# A status marker must never interrupt Claude if the pane has gone away.
dev="$HOOK_DIR/../../../tmux_and_worktrees/bin/dev"
if [ "$1" = event ]; then
    "$dev" _claude-event "$PPID" >/dev/null 2>&1 || true
else
    "$dev" _working "$1" "$PPID" >/dev/null 2>&1 || true
fi
