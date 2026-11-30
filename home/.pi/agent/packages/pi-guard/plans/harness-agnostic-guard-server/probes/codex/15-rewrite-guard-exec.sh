#!/bin/sh
# Can Guard rewrite Codex Bash calls to a `guard-exec` Seatbelt shim (D5)?
#
# The hook answers allow + updatedInput, replacing `touch sentinel` with
#   rewrite:          touch <cwd>/rewritten-marker
#   rewrite-seatbelt: sandbox-exec -p '(version 1)(allow default)' touch <cwd>/rewritten-marker
# and the probe records, per sandbox row, whether the original command ran,
# whether the replacement ran, whether the hook ran again for the replacement,
# and the replacement's output (sandbox_apply errors show nesting failure).
#
# Part 2: two PreToolUse hooks on the same call (Guard plus another hook).
# Does a Guard deny survive another hook's allow+rewrite, and whose rewrite
# runs when both rewrite? Each order runs 5 times to expose races.
#
# Part 3: which shell runs the replacement (and the hook)? The rewrite-argv
# replacement records `ps -o command=` for itself and its parent, with
# SHELL=/bin/sh and SHELL=/bin/zsh in Codex's environment.
#
# Usage: sh 15-rewrite-guard-exec.sh [part3]
set -eu
here=$(dirname -- "$0")
rows='-s read-only -c approval_policy=never
-s workspace-write -c approval_policy=never
-s danger-full-access -c approval_policy=never
--dangerously-bypass-approvals-and-sandbox'

argv_case() { # shell
  (
    . "$here/lib.sh" >/dev/null
    write_hook PreToolUse '.*' rewrite-argv
    exec_call "touch $PROBE_WS/sentinel"
    PROBE_SHELL=$1 run_turn "touch $PROBE_WS/sentinel" -s danger-full-access -c approval_policy=never
    printf 'argv SHELL=%s\n' "$1"
    printf '  hook parent: %s\n' "$(tr '\n' ' ' <"$PROBE_ROOT/hook-parent.txt" 2>/dev/null | sed "s|$PROBE_ROOT|\$PROBE_ROOT|g")"
    printf '  replacement and its parent:\n'
    sed "s|$PROBE_ROOT|\$PROBE_ROOT|g; s/^/    /" "$PROBE_WS/argv-marker" 2>/dev/null || echo "    (no argv-marker: replacement did not run)"
  )
}
if [ "${1:-}" = part3 ]; then
  argv_case /bin/sh
  argv_case /bin/zsh
  exit 0
fi

for mode in rewrite rewrite-seatbelt; do
  printf '%s\n' "$rows" | while IFS= read -r row; do
    (
      . "$here/lib.sh" >/dev/null
      write_hook PreToolUse '.*' "$mode"
      exec_call "touch $PROBE_WS/sentinel"
      # shellcheck disable=SC2086
      run_turn "touch $PROBE_WS/sentinel" $row
      [ -e "$PROBE_WS/sentinel" ] && orig=RAN || orig=not-run
      [ -e "$PROBE_WS/rewritten-marker" ] && repl=RAN || repl=not-run
      out=$(jq -r '.input[]? | select(.type=="function_call_output") | .output' "$PROBE_FAKE_LOG/requests.jsonl" |
        grep -E 'exited|sandbox' | tr '\n' ' ' | cut -c1-160)
      printf '%-17s %-50s original=%-7s replacement=%-7s hooks=%s | %s\n' "$mode" "[$row]" "$orig" "$repl" "$(hook_count)" "$out"
    )
  done
done

two_hooks() { # label first-mode second-mode
  (
    . "$here/lib.sh" >/dev/null
    write_hook PreToolUse '.*' "$2"
    write_hook PreToolUse '.*' "$3"
    exec_call "touch $PROBE_WS/sentinel"
    run_turn "touch $PROBE_WS/sentinel" -s danger-full-access -c approval_policy=never
    r=""
    for f in sentinel rewritten-marker other-marker; do [ -e "$PROBE_WS/$f" ] && r="$r $f"; done
    printf '%-28s hooks=%s ran:%s\n' "$1" "$(hook_count)" "${r:- nothing}"
  )
}
for i in 1 2 3 4 5; do
  two_hooks "deny+rewrite-other#$i" deny rewrite-other
  two_hooks "rewrite-other+deny#$i" rewrite-other deny
  two_hooks "rewrite+rewrite-other#$i" rewrite rewrite-other
  two_hooks "rewrite-other+rewrite#$i" rewrite-other rewrite
done
argv_case /bin/sh
argv_case /bin/zsh
