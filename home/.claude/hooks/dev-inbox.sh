#!/usr/bin/env bash
# asyncRewake hook: wait for dev messages to this pane's dev session. Exit 2
# with the messages on stderr wakes Claude; anything else ends quietly.
# Invoked with `exec` so the waiter's parent is the long-lived Claude process,
# which it watches to exit when Claude does. Never reads hook input.
set -euo pipefail
[ -n "${TMUX:-}" ] && [ -n "${TMUX_PANE:-}" ] || exit 0
HOOK_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
. "$HOOK_DIR/hook-input.sh"
hook_add_homebrew_to_path
exec "$HOOK_DIR/../../../tmux_and_worktrees/bin/dev" _inbox wait
