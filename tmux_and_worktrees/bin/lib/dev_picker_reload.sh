#!/usr/bin/env bash
# fzf owns this reload process group (and cancels it on toggle/exit).
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
source "$SCRIPT_DIR/lib/tmux_worktree.sh"
source "$SCRIPT_DIR/lib/dev_inventory.sh"
root="$DEV_PICKER_DIR"
stage="$(mktemp -d "$root/reload.XXXXXX")"
trap 'rm -rf "$stage"' EXIT
mode=picker
prefix=a
target=all
if [ "${1:-}" = refresh ] && [ "${FZF_PROMPT:-}" = 'OPEN> ' ]; then
    mode=open
    prefix=o
    target=open
fi
refresh() {
    if [ "${1:-}" = refresh ]; then tmux_worktree_refresh_branches; fi
}
if refresh "${1:-}" 2>"$stage/error" &&
    tmux_worktree_inventory "$mode" >"$stage/raw" 2>>"$stage/error" &&
    python3 "$SCRIPT_DIR/lib/dev_picker_format.py" "$stage/raw" "$prefix" >"$stage/display" 2>>"$stage/error" &&
    {
        if [ "${1:-}" = refresh ] && [ "$target" = all ]; then
            tmux_worktree_inventory open >"$stage/open.raw" &&
                python3 "$SCRIPT_DIR/lib/dev_picker_format.py" "$stage/open.raw" o >"$stage/open"
        fi
    } 2>>"$stage/error"; then
    if [ -f "$stage/open.raw" ]; then
        mv "$stage/open.raw" "$root/open.raw"
        mv "$stage/open" "$root/open"
    fi
    mv "$stage/raw" "$root/$target.raw"
    mv "$stage/display" "$root/$target"
    rm -f "$root/error"
    cat "$root/$target"
else
    # Always complete the reload so load clears Loading, including failures.
    # Details are printed by the public CLI on exit; the UI gives a safe action.
    mv "$stage/error" "$root/error"
    printf 'ID\tUnable to load available sessions/worktrees\n'
fi
