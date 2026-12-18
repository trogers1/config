#!/usr/bin/env bash
# Installed Pi SDK + real native CLI in a private server. The faux provider
# controls only turn outcomes; no real accounts, network, or user transcripts.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
. "$ROOT/tests/support/dev-real-tmux.sh" dev-health
DEV="$ROOT/tmux_and_worktrees/bin/dev"
dev_test_home
dev_test_pi_standin
dev_test_sessions worker
agent="$(pane worker-dev:agent)"
in_pane "$agent" "$DEV" report --stage implementing --summary 'Keep this milestone'
in_pane "$agent" node "$ROOT/tests/support/pi-dev-health.mjs"
