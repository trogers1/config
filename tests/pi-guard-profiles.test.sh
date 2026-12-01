#!/usr/bin/env bash
# Checks that this repository's personal pi-guard profiles file loads and
# composes, through Guard's own read-only startup validator. It does not check
# what the profiles decide. The pi-guard package suite uses synthetic profiles
# only; this is where the personal file is tested.
set -euo pipefail

repo=$(cd "$(dirname "$0")/.." && pwd)
package="$repo/home/.pi/agent/packages/pi-guard"
config="${PI_GUARD_PROFILES_UNDER_TEST:-$repo/home/.pi/agent/pi-guard/profiles.jsonc}"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

# A missing file would silently validate the built-in profiles instead.
[[ -f "$config" ]] || { echo "profiles file not found: $config" >&2; exit 1; }
# The validator changes directory before reading the file, so pass it an
# absolute path.
config="$(cd "$(dirname "$config")" && pwd)/$(basename "$config")"
[[ -d "$package/node_modules" ]] || {
  echo "pi-guard dependencies missing; run npm ci in $package" >&2
  exit 1
}

# Loading any profile validates and composes every profile in the file. An
# inherited PI_SUBAGENT_PROFILE would override the requested profile.
env -u PI_SUBAGENT_PROFILE PI_GUARD_PROFILE_CONFIG="$config" \
  node "$package/guard-profile.mjs" --profile builtin:default --cwd "$tmp" \
  >/dev/null
echo "ok: pi-guard profiles file loads and composes: $config"
