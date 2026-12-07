# Shared, read-only inventory for dev --list and dev switch.
# Rows: kind<TAB>session<TAB>branch<TAB>checkout-status<TAB>absolute-path.
# Nonempty placeholders keep Bash's tab-delimited read from shifting fields.
# Timer and picker share branch refresh; recovery records/session names stay intact.
tmux_worktree_refresh_branches() {
    local session="" checkout_path="" info="" branch="" status="" sessions=""
    sessions="$(tmux list-sessions -F '#{session_name}')" || return 1
    while IFS= read -r session; do
        [ -n "$session" ] || continue
        checkout_path="$(tmux_worktree_get_session_worktree_path "=$session" || true)"
        [ -n "$checkout_path" ] || continue
        info="$(tmux_worktree_checkout_info "$checkout_path" - picker)" || return 1
        IFS=$'\t' read -r branch status <<<"$info"
        [ "$status" = ready ] || continue
        if [ "$(tmux_worktree_get_session_worktree_path "=$session" || true)" = "$checkout_path" ]; then
            tmux set-environment -t "=$session" DTREE_BRANCH "$branch" || return 1
        fi
    done <<<"$sessions"
}

tmux_worktree_checkout_info() {
    local checkout_path="$1"
    local branch="${2:--}"
    local checkout_root=""
    local status=""
    local detail="${3:-detailed}"

    if [ ! -d "$checkout_path" ]; then
        printf '%s\tmissing\n' "$branch"
        return
    fi
    if ! command -v git >/dev/null 2>&1 || ! checkout_root="$(git -C "$checkout_path" rev-parse --show-toplevel 2>/dev/null)"; then
        printf '%s\tnot-git\n' "$branch"
        return
    fi
    if [ "$(tmux_worktree_physical_path "$checkout_root")" != "$(tmux_worktree_physical_path "$checkout_path")" ]; then
        printf '%s\tunavailable\n' "$branch"
        return
    fi
    branch="$(git -C "$checkout_path" symbolic-ref --quiet --short HEAD || true)"
    if [ "$detail" != detailed ]; then
        printf '%s\tready\n' "${branch:-(detached)}"
        return
    fi
    status="$(git --no-optional-locks -C "$checkout_path" status --porcelain)" || return 1
    if [ -n "$status" ]; then status=dirty; else status=clean; fi
    printf '%s\t%s\n' "${branch:-(detached)}" "$status"
}

tmux_worktree_inventory_row() {
    local kind="$1" session="$2" checkout_path="$3" branch="${4:--}"
    local info="" value="" mode="${5:-detailed}"
    # The existing Git/tmux helpers exchange line-oriented paths. Reject
    # unsupported delimiters explicitly rather than connecting to a wrong path.
    case "$checkout_path" in
        /*) ;;
        *) echo "dev inventory: expected an absolute checkout path: $checkout_path" >&2; return 1 ;;
    esac
    for value in "$session" "$checkout_path" "$branch"; do
        if printf '%s' "$value" | LC_ALL=C grep -q '[[:cntrl:]]'; then
            echo 'dev inventory: control characters in names or paths are unsupported' >&2
            return 1
        fi
    done
    if [ "$mode" != detailed ] && [ "$kind" = open ]; then
        info="$(printf '%s\t-' "$branch")"
    elif [ "$mode" != detailed ] && [ "$kind" = available ]; then
        if [ -d "$checkout_path" ]; then info="$(printf '%s\tready' "$branch")"
        else info="$(printf '%s\tmissing' "$branch")"; fi
    else
        info="$(tmux_worktree_checkout_info "$checkout_path" "$branch" "$mode")" || return 1
    fi
    printf '%s\t%s\t%s\t%s\n' "$kind" "$session" "$info" "$checkout_path"
}

tmux_worktree_inventory() {
    local LC_ALL=C # Bash 3.2 read must preserve multibyte path bytes exactly.
    local mode="${1:-detailed}"
    local session="" checkout_path="" branch="" repo_root=""
    local sessions="" records="" worktrees="" created="" session_id="" index="" live_index=""
    local seen_paths=("") # Keep expansion safe under Bash 3.2's nounset.
    local live_paths=("") live_sessions=("") live_branches=("")

    # Only path-tagged sessions are managed; never infer ownership from names.
    # Creation time/id gives pre-registry sessions a deterministic opening order.
    if command -v tmux >/dev/null 2>&1; then
        sessions="$(tmux list-sessions -F $'#{session_created}\t#{session_id}\t#{session_name}' 2>/dev/null | sort -t $'\t' -k1,1n -k2.2,2n || true)"
        while IFS=$'\t' read -r created session_id session; do
            [ -n "$session" ] || continue
            checkout_path="$(tmux_worktree_get_session_worktree_path "$session" || true)"
            [ -n "$checkout_path" ] || continue
            branch="$(tmux_worktree_get_session_env "$session" DTREE_BRANCH || true)"
            live_paths+=("$checkout_path")
            live_sessions+=("$session")
            live_branches+=("${branch:--}")
        done <<<"$sessions"
    fi

    # The small registry defines opening order for both scopes. OPEN uses cached
    # tmux metadata; periodic/manual refresh owns branch freshness.
    records="$(tmux_worktree_registry list)" || return 1
    while IFS=$'\t' read -r checkout_path session; do
        [ -n "$checkout_path" ] || continue
        live_index=""
        for index in "${!live_paths[@]}"; do
            if [ "${live_paths[$index]}" = "$checkout_path" ]; then live_index="$index"; break; fi
        done
        if [ -n "$live_index" ]; then
            tmux_worktree_inventory_row open "${live_sessions[$live_index]}" "$checkout_path" "${live_branches[$live_index]}" "$mode" || return 1
        elif [ "$mode" != open ]; then
            tmux_worktree_inventory_row saved "$session" "$checkout_path" - "$mode" || return 1
        fi
        seen_paths+=("$checkout_path")
    done <<<"$records"

    # Never hide live tagged sessions that predate persistent tracking.
    for index in "${!live_paths[@]}"; do
        checkout_path="${live_paths[$index]}"
        [ -n "$checkout_path" ] || continue
        if tmux_worktree_session_is_excluded "$checkout_path" "${seen_paths[@]}"; then continue; fi
        tmux_worktree_inventory_row open "${live_sessions[$index]}" "$checkout_path" "${live_branches[$index]}" "$mode" || return 1
        seen_paths+=("$checkout_path")
    done
    [ "$mode" != open ] || return 0

    if command -v git >/dev/null 2>&1 && git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
        repo_root="$(tmux_worktree_main_repo_root)" || return 1
        worktrees="$(tmux_worktree_list_worktrees "$repo_root")" || return 1
        while IFS=$'\t' read -r checkout_path branch; do
            [ -n "$checkout_path" ] || continue
            if tmux_worktree_session_is_excluded "$checkout_path" "${seen_paths[@]}"; then continue; fi
            tmux_worktree_inventory_row available - "$checkout_path" "${branch:-(detached)}" "$mode" || return 1
        done <<<"$worktrees"
    fi
}

tmux_worktree_print_inventory() {
    local LC_ALL=C
    local kind="" session="" branch="" status="" checkout_path="" repo_root=""
    if command -v git >/dev/null 2>&1 && git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
        repo_root="$(tmux_worktree_main_repo_root)" || return 1
        printf 'Repository: %s\nDefault worktree directory: %s\n\n' "$repo_root" "$(tmux_worktree_default_root "$repo_root")"
    else
        printf 'Outside a Git checkout; showing managed sessions only.\n\n'
    fi
    if [ ! -s "$1" ]; then
        printf 'No managed sessions or available worktrees.\n'
        return
    fi
    while IFS=$'\t' read -r kind session branch status checkout_path; do
        printf '%s: %s\n  path: %s\n  branch: %s\n  status: %s\n' "$kind" "$session" "$checkout_path" "$branch" "$status"
        case "$kind" in
            open)
                if [ -n "${TMUX:-}" ]; then
                    printf '  connect: tmux switch-client -t %q\n' "=$session"
                else
                    printf '  connect: tmux attach-session -t %q\n' "=$session"
                fi
                ;;
            saved) printf '  connect: dev switch (select this saved session; exact resume only)\n' ;;
            available)
                case "$status" in
                    clean|dirty) printf '  connect: dev new %q\n' "$checkout_path" ;;
                    *) printf '  connect: unavailable; restore this checkout first\n' ;;
                esac
                ;;
        esac
        printf '\n'
    done <"$1"
}

# Inventory snapshots are shared by display and selection validation. No picker
# text is ever interpreted as shell code.
tmux_worktree_list_inventory() (
    local snapshot=""
    snapshot="$(mktemp)" || return 1
    trap 'rm -f "$snapshot"' EXIT
    tmux_worktree_inventory >"$snapshot" || return 1
    tmux_worktree_print_inventory "$snapshot"
)

tmux_worktree_picker_fzf() {
    local popup=()
    if [ -n "${TMUX:-}" ]; then popup=(--tmux=center,80%,70%); fi
    FZF_DEFAULT_OPTS= FZF_DEFAULT_OPTS_FILE=/dev/null fzf ${popup[@]+"${popup[@]}"} "$@"
}

tmux_worktree_pick_inventory() {
    local LC_ALL=C
    local snapshot="$1" scope="$2" query="$3" selection="" row="" found=false code=0 index="" toggle=""
    local snapshot_raw="" snapshot_display="" action=connect
    local picker_args=(--no-multi --delimiter=$'\t' --with-nth=2..
        --header-lines=1 --query="$query" --print-query --expect=ctrl-x)
    local open_header='OPEN sessions | Ctrl+A: show ALL | Ctrl+R: refresh | Ctrl+X: actions | Esc: cancel'
    local all_header='ALL sessions/worktrees | Ctrl+A: show OPEN | Ctrl+R: refresh | Ctrl+X: actions | Esc: cancel'
    local loading_header='Loading available sessions/worktrees… | Ctrl+A: show OPEN sessions | Esc: cancel'
    if [ "$scope" = all ]; then
        picker_args+=(--prompt='ALL> ' --header="$loading_header" --bind='start:reload(exec bash "$DEV_PICKER_HELPER")')
    else
        picker_args+=(--prompt='OPEN> ' --header="$open_header")
    fi
    tmux_worktree_inventory open >"$snapshot/open.raw" || return 1
    python3 "$SCRIPT_DIR/lib/dev_picker_format.py" "$snapshot/open.raw" o >"$snapshot/open" || return 1
    # Fixed commands only: no query or inventory text is interpreted by a shell.
    # reload (not execute) lets fzf render Loading immediately, show its native
    # spinner, and cancel the entire discovery process group on toggle or exit.
    toggle='if [ "$FZF_PROMPT" = "OPEN> " ]; then printf "change-prompt(ALL> )+change-header(%s)+reload(exec bash \"$DEV_PICKER_HELPER\")" "$DEV_PICKER_LOADING_HEADER"; else printf "change-prompt(OPEN> )+change-header(%s)+reload(rm -f \"$DEV_PICKER_DIR/error\"; cat \"$DEV_PICKER_OPEN\")" "$DEV_PICKER_OPEN_HEADER"; fi'
    local loaded='if [ -f "$DEV_PICKER_DIR/error" ]; then printf "%s" "change-header(Refresh/discovery failed — Esc: cancel and run dev --list for details | Ctrl+R: retry)"; elif [ "$FZF_PROMPT" = "ALL> " ]; then printf "change-header(%s)" "$DEV_PICKER_ALL_HEADER"; else printf "change-header(%s)" "$DEV_PICKER_OPEN_HEADER"; fi'
    picker_args+=(--bind="ctrl-a:transform:$toggle"
        --bind='ctrl-r:change-header(Refreshing branches… | Ctrl+R: refresh)+reload(exec bash "$DEV_PICKER_HELPER" refresh)'
        --bind="load:transform:$loaded")
    local input="$snapshot/open"
    if [ "$scope" = all ]; then input=/dev/null; fi
    # A cancelled reload may leave an old ALL snapshot; never accept it in a
    # new picker before the new discovery has published its rows.
    rm -f "$snapshot/error" "$snapshot/all" "$snapshot/all.raw"
    selection="$(DEV_PICKER_DIR="$snapshot" DEV_PICKER_ALL="$snapshot/all" DEV_PICKER_OPEN="$snapshot/open" \
        DEV_PICKER_HELPER="$SCRIPT_DIR/lib/dev_picker_reload.sh" \
        DEV_PICKER_OPEN_HEADER="$open_header" DEV_PICKER_ALL_HEADER="$all_header" \
        DEV_PICKER_LOADING_HEADER="$loading_header" \
        tmux_worktree_picker_fzf "${picker_args[@]}" <"$input")" || code=$?
    if [ -f "$snapshot/error" ]; then
        echo 'dev switch: unable to refresh/load sessions/worktrees; fix discovery and retry (dev --list for details).' >&2
        cat "$snapshot/error" >&2
        return 1
    fi
    case "$code" in
        0) ;;
        1|130) return 0 ;;
        *) echo "dev switch: fzf failed (exit $code)" >&2; return "$code" ;;
    esac
    [[ "$selection" = *$'\n'* ]] || return 0
    query="${selection%%$'\n'*}"
    selection="${selection#*$'\n'}"
    case "${selection%%$'\n'*}" in
        ctrl-x) action=actions ;;
        '') ;;
        *) echo 'dev switch: invalid picker action' >&2; return 1 ;;
    esac
    [[ "$selection" = *$'\n'* ]] || return 0
    selection="${selection#*$'\n'}"
    index="${selection%%$'\t'*}"
    case "$index" in
        o*) scope=open; snapshot_raw="$snapshot/open.raw"; snapshot_display="$snapshot/open" ;;
        a*) scope=all; snapshot_raw="$snapshot/all.raw"; snapshot_display="$snapshot/all" ;;
        *) snapshot_raw=""; snapshot_display="" ;;
    esac
    if [ -f "$snapshot_display" ]; then
        while IFS= read -r row; do
            if [ "$selection" = "$row" ]; then found=true; break; fi
        done <"$snapshot_display"
    fi
    if [ "$found" != true ]; then
        echo 'dev switch: invalid picker selection (not an inventory entry)' >&2
        return 1
    fi
    index="${index#?}"
    row="$(awk -v selected="$index" 'NR == selected' "$snapshot_raw")" || return 1
    printf '%s\n' "$action" "$scope" "$query" "$row"
}

# A menu cancellation returns no choice, but a failed fzf invocation is an error.
tmux_worktree_picker_menu() {
    local prompt="$1" code=0
    shift
    tmux_worktree_picker_fzf --no-multi --disabled --layout=reverse --prompt="$prompt> " "$@" || code=$?
    case "$code" in
        0|1|130) ;;
        *) echo "dev switch: fzf menu failed (exit $code)" >&2; return "$code" ;;
    esac
}

tmux_worktree_picker_progress() {
    local log="$1" message="$2"
    shift 2
    # The lifecycle action is the pipe producer, not an fzf reload command.
    # fzf shows its input spinner until EOF; dismissing its UI cannot cancel
    # the mutation and Bash waits for both sides of the pipeline.
    { status=0; "$@" </dev/null >"$log" 2>&1 || status=$?; exit "$status"; } |
        tmux_worktree_picker_fzf --disabled --prompt='Working> ' --header="$message" \
            --bind='load:abort,enter:ignore,esc:ignore,ctrl-c:ignore' >/dev/null || return "${PIPESTATUS[0]}"
}

tmux_worktree_picker_actions() {
    local snapshot="$1" kind="$2" checkout_path="$3" choice="" repo_root="" checkout_root=""
    local question="" progress="" branch="" confirm="" log="$1/action.log"
    local close='Close session(s)' remove='Remove worktree…' cancel='Cancel'
    local choices=("$cancel") command=()
    if [ "$kind" = open ]; then choices+=("$close"); fi
    # Only show removal for a linked checkout. dev kill revalidates the target
    # and enforces its dirty/protected-branch checks at execution time.
    if checkout_root="$(git -C "$checkout_path" rev-parse --show-toplevel 2>/dev/null)" &&
        repo_root="$(tmux_worktree_main_repo_root "$checkout_path")" &&
        [ "$(tmux_worktree_physical_path "$checkout_path")" = "$(tmux_worktree_physical_path "$checkout_root")" ] &&
        [ "$(tmux_worktree_physical_path "$checkout_path")" != "$(tmux_worktree_physical_path "$repo_root")" ]; then
        choices+=("$remove")
    fi
    local header="$checkout_path"
    if [ "${#choices[@]}" -eq 1 ]; then header+=$'\nNo close or remove action is available for this entry.'; fi
    choice="$(printf '%s\n' "${choices[@]}" | tmux_worktree_picker_menu Actions --header="$header")" || return $?
    case "$choice" in
        ''|"$cancel") return 0 ;;
        "$close")
            [ "$kind" = open ] || { echo 'dev switch: only open sessions can be closed' >&2; return 1; }
            progress='Closing sessions…'
            command=(close --path "$checkout_path")
            ;;
        "$remove")
            tmux_worktree_session_is_excluded "$remove" "${choices[@]}" || { echo 'dev switch: not a linked worktree' >&2; return 1; }
            question='Remove this checkout and close its sessions?'
            if branch="$(git -C "$checkout_path" symbolic-ref --quiet --short HEAD)"; then
                question+=$'\nCurrent branch: '"$branch"$'\nThe local branch will also be deleted if Git allows.'
            fi
            confirm="$(printf '%s\n' "$cancel" "$remove" | tmux_worktree_picker_menu Confirm --header="$checkout_path"$'\n'"$question")" || return $?
            case "$confirm" in
                ''|"$cancel") return 0 ;;
                "$remove") ;;
                *) echo 'dev switch: invalid confirmation selection' >&2; return 1 ;;
            esac
            progress='Removing worktree…'
            command=(kill --yes -- "$checkout_path")
            ;;
        *) echo 'dev switch: invalid action menu selection' >&2; return 1 ;;
    esac
    if ! tmux_worktree_picker_progress "$log" "$progress $checkout_path" "$SCRIPT_DIR/dev" "${command[@]}"; then
        cat "$log" >&2
        printf 'Back to picker\n' | DEV_PICKER_LOG="$log" tmux_worktree_picker_menu Result \
            --header='Action failed or was only partially completed. Enter/Esc: refresh picker.' \
            --preview='cat "$DEV_PICKER_LOG"' --preview-window=up:60%:wrap >/dev/null || return $?
    fi
    # If the picker was launched outside tmux from the worktree it removed,
    # continue discovery from the primary checkout rather than a deleted cwd.
    if [ ! -d "$PWD" ] && [ -n "$repo_root" ]; then cd "$repo_root" || return 1; fi
}

tmux_worktree_switch_inventory() (
    local LC_ALL=C
    local snapshot="" result="" action="" scope=open query=""
    local kind="" session="" branch="" status="" checkout_path="" origin=""
    if ! command -v fzf >/dev/null 2>&1; then
        echo 'dev switch requires fzf; install fzf and retry.' >&2
        return 1
    fi
    snapshot="$(mktemp -d)" || return 1
    trap 'rm -rf "$snapshot"' EXIT
    while :; do
        result="$(tmux_worktree_pick_inventory "$snapshot" "$scope" "$query")" || return $?
        [ -n "$result" ] || return 0
        {
            IFS= read -r action
            IFS= read -r scope
            IFS= read -r query
            IFS=$'\t' read -r kind session branch status checkout_path
        } <<<"$result"
        if [ "$action" = connect ]; then break; fi
        origin="$(tmux_worktree_current_session_name)"
        tmux_worktree_picker_actions "$snapshot" "$kind" "$checkout_path" || return $?
        # Closing the launching session may switch or detach the tmux client.
        if [ -n "$origin" ] && ! tmux has-session -t "=$origin" 2>/dev/null; then return 0; fi
    done
    rm -rf "$snapshot"
    trap - EXIT
    case "$kind" in
        open) ;;
        saved)
            # Wait for the lifecycle wrapper to exit and release its lock BEFORE
            # attaching (which can remain blocked for the client's lifetime).
            tmux_worktree_registry run python3 "$SCRIPT_DIR/lib/dev_registry.py" resume "$checkout_path" || return 1
            session="$(tmux_worktree_find_session_for_worktree_path "$checkout_path")" || return 1
            if [ -z "$session" ]; then
                echo "dev switch: restored session not found for $checkout_path" >&2
                return 1
            fi
            ;;
        available)
            case "$status" in
                ready) "$SCRIPT_DIR/dev" new "$checkout_path"; return ;;
                *) echo "dev switch: checkout unavailable ($status): $checkout_path" >&2; return 1 ;;
            esac
            ;;
        *) echo "dev switch: invalid inventory kind: $kind" >&2; return 1 ;;
    esac
    if [ -n "${TMUX:-}" ]; then
        tmux switch-client -t "=$session"
    else
        tmux attach-session -t "=$session"
    fi
)
