#!/bin/sh
# Stand-in for guard-exec: records that it ran and the command it was handed,
# and does NOT execute it. A probe that sees this marker and no original side
# effect shows the host executed the rewritten command, not the original.
# Usage: sh guard_exec_shim.sh -- <original command string>
shift
printf '%s\n' "$1" >>"${SHIM_MARKER:-$PROBE_LOG/shim-ran.txt}"
echo "guard-exec stand-in: refused to run: $1"
