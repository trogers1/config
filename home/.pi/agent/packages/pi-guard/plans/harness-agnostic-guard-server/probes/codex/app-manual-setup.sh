#!/bin/sh
# Create the disposable project for the manual Codex app probe (B4). Prints the
# folder to open in the app. It touches no ~/.codex file itself; approving the
# project and hook trust in the app writes [projects."<dir>"] and
# [hooks.state."<dir>/.codex/config.toml:..."] entries to ~/.codex/config.toml,
# which the cleanup step removes. See ../results/codex/README.md.
set -eu
here=$(CDPATH= cd -P -- "$(dirname -- "$0")" && pwd)
dir=${1:-$HOME/guard-codex-app-probe}
[ -e "$dir" ] && { echo "refusing: $dir exists" >&2; exit 64; }
mkdir -p "$dir/.codex"
git -C "$dir" init -q
cat >"$dir/.codex/config.toml" <<EOT
[[hooks.PreToolUse]]
matcher = ".*"
[[hooks.PreToolUse.hooks]]
type = "command"
command = "/usr/bin/python3 -I $here/hooks/app_probe.py"
timeout = 30
EOT
echo "$dir"
