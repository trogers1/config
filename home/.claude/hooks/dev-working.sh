#!/usr/bin/env bash
# Invoked with `exec` by the Claude hook so PPID is the long-lived Claude
# process, not the temporary command shell. Only worker events read stdin,
# to get the worker ID (never prompt or transcript contents).
set -euo pipefail
[ -n "${TMUX:-}" ] && [ -n "${TMUX_PANE:-}" ] || exit 0
HOOK_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
. "$HOOK_DIR/hook-input.sh"
hook_add_homebrew_to_path
# A status marker must never interrupt Claude if the pane has gone away.
"$HOOK_DIR/../../../tmux_and_worktrees/bin/dev" _working "$1" "$PPID" >/dev/null 2>&1 || true
