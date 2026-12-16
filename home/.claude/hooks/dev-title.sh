#!/usr/bin/env bash
# SessionStart and UserPromptSubmit: keep Claude's session title and the dev
# session name in sync (dev rename <-> /rename). Prints hook JSON that sets
# sessionTitle to the dev name and/or a systemMessage, or nothing. SessionStart
# only proposes a title; UserPromptSubmit also records it. Reads only
# session_id, session_title, agent_id and the event name from the input.
set -euo pipefail
[ -n "${TMUX:-}" ] && [ -n "${TMUX_PANE:-}" ] || exit 0
HOOK_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
. "$HOOK_DIR/hook-input.sh"
hook_add_homebrew_to_path
exec "$HOOK_DIR/../../../tmux_and_worktrees/bin/dev" _agent-title claude
