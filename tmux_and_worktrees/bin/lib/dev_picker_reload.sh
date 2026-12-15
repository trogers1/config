#!/usr/bin/env bash
# fzf owns this reload process group (and cancels it on toggle/exit).
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
source "$SCRIPT_DIR/lib/tmux_worktree.sh"
source "$SCRIPT_DIR/lib/dev_inventory.sh"
root="$DEV_PICKER_DIR"
case "${FZF_PROMPT:-ALL> }" in
    'OPEN> ') view=open ;;
    'ALL> ') view=all ;;
    'OPEN PINS> ') view=open-pins ;;
    'ALL PINS> ') view=all-pins ;;
    *) echo 'dev switch: unrecognized picker prompt' >&2; exit 1 ;;
esac
case "${1:-}" in
    toggle-scope|toggle-pins)
        next="$view"
        unbind=''
        reload='exec bash "$DEV_PICKER_HELPER" cached'
        if [ "$1" = toggle-pins ]; then
            case "$view" in
                *-pins) next="${view%-pins}" ;;
                *) next="$view-pins" ;;
            esac
            header="$(tmux_worktree_picker_header "$next")"
        elif [[ "$view" = open* ]]; then
            next="all${view#open}"
            reload='exec bash "$DEV_PICKER_HELPER"'
            unbind='unbind(ctrl-f)+'
            header='Loading available sessions/worktrees… | Ctrl+A: show OPEN sessions | Esc: cancel'
        else
            next="open${view#all}"
            header="$(tmux_worktree_picker_header "$next")"
        fi
        printf '%schange-prompt(%s)+change-header(%s)+reload(%s)' "$unbind" "$(tmux_worktree_picker_prompt "$next")" "$header" "$reload"
        exit 0
        ;;
    toggle-fold)
        # Re-render the cached view only; folding never runs discovery.
        # Ctrl+F is unbound while discovery runs, and load rebinds it.
        if [ -f "$root/folded" ]; then rm "$root/folded"; else : >"$root/folded"; fi
        printf 'change-header(%s)+reload(%s)' "$(tmux_worktree_picker_header "$view")" 'exec bash "$DEV_PICKER_HELPER" cached'
        exit 0
        ;;
    loaded)
        if [ -f "$root/pin-error" ]; then
            header='Pin update failed — Esc: show error | Ctrl+R: refresh'
        elif [ -f "$root/error" ]; then
            header='Refresh/discovery failed — Esc: cancel and run dev --list for details | Ctrl+R: retry'
        else
            header="$(tmux_worktree_picker_header "$view")"
        fi
        printf 'change-header(%s)' "$header"
        exit 0
        ;;
    cached)
        if [ -f "$root/${view%-pins}" ]; then
            rm -f "$root/error"
            tmux_worktree_picker_print_view "$view" "$root/${view%-pins}"
            exit 0
        fi
        ;;
    pin|refresh|'') ;;
    *) echo "dev switch: unknown picker reload command: $1" >&2; exit 1 ;;
esac
stage="$(mktemp -d "$root/reload.XXXXXX")"
trap 'rm -rf "$stage"' EXIT

update_pin() {
    local id="${1#p}" target="" row="" kind="" session="" branch="" status="" path="" prefix=""
    # fzf passes only a hidden ID, never the path or rendered text. Resolve
    # it against the same inventory snapshot used by ordinary selection.
    case "$id" in
        o*) target=open ;;
        a*) target=all ;;
        *) echo 'dev switch: invalid pin selection' >&2; return 1 ;;
    esac
    if [ "$target" != "${view%-pins}" ] || ! [[ "$id" =~ ^[oa][1-9][0-9]*p?$ ]] ||
        ! awk -F '\t' -v id="$id" '$1 == id {found = 1} END {exit !found}' "$root/$target"; then
        echo 'dev switch: pin selection is no longer in this view' >&2
        return 1
    fi
    row="$(tmux_worktree_picker_raw_row "$root/$target.raw" "$id")" || return 1
    IFS=$'\t' read -r kind session branch status path <<<"$row"
    python3 "$SCRIPT_DIR/lib/dev_picker_pins.py" "$path" || return 1
    # A pin changes order/formatting, not inventory. Refresh both cached views
    # without running discovery or replacing any raw checkout identities.
    for target in open all; do
        if [ -f "$root/$target.raw" ]; then
            prefix="${target:0:1}"
            python3 "$SCRIPT_DIR/lib/dev_picker_format.py" "$root/$target.raw" "$prefix" >"$stage/$target" || return 1
        fi
    done
    for target in open all; do
        if [ -f "$stage/$target" ]; then mv "$stage/$target" "$root/$target" || return 1; fi
    done
}

if [ "${1:-}" = pin ]; then
    if update_pin "${2:-}" 2>"$stage/error"; then
        rm -f "$root/pin-error"
    else
        mv "$stage/error" "$root/pin-error"
    fi
    tmux_worktree_picker_print_view "$view" "$root/${view%-pins}"
    exit 0
fi

mode=picker
prefix=a
target=all
if [ "${view%-pins}" = open ]; then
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
    rm -f "$root/error" "$root/pin-error"
    tmux_worktree_picker_print_view "$view" "$root/$target"
else
    # Always complete the reload so load clears Loading, including failures.
    # Details are printed by the public CLI on exit; the UI gives a safe action.
    mv "$stage/error" "$root/error"
    printf 'ID\tUnable to load available sessions/worktrees\n'
fi
