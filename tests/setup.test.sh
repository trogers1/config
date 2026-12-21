#!/usr/bin/env bash
set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TMP_DIR="$(mktemp -d)"
SOCKET="setup-hooks-$$"
trap 'tmux -L "$SOCKET" kill-server 2>/dev/null || true; rm -rf "$TMP_DIR"' EXIT
export XDG_STATE_HOME="$TMP_DIR/state"
unset TMUX TMUX_PANE DEV_LIFECYCLE_LOCK_FD

fail() { printf 'FAIL: %s\n' "$*" >&2; exit 1; }
assert_exists() { [ -e "$1" ] || [ -L "$1" ] || fail "expected $1 to exist"; }
assert_absent() { [ ! -e "$1" ] && [ ! -L "$1" ] || fail "expected $1 to be absent"; }
assert_equals() { [ "$1" = "$2" ] || fail "expected '$2', got '$1'"; }

# Probe the installers' declared minimum instead of duplicating it in fixtures.
PI_MINIMUM="$(python3 -c 'import re,sys; print(re.search(r"pi_minimum=\"([^\"]+)\"", open(sys.argv[1]).read())[1])' "$REPO_DIR/setup.sh")"
TMUX_MINIMUM="$(python3 -c 'import re,sys; print(re.search(r"tmux_minimum=\"([^\"]+)\"", open(sys.argv[1]).read())[1])' "$REPO_DIR/setup.sh")"
python3 - "$REPO_DIR/setup.ps1" "$PI_MINIMUM" <<'PY'
import re, sys
assert re.search(r"\$piMinimum = '([^']+)'", open(sys.argv[1]).read())[1] == sys.argv[2]
PY
FAKE_BIN="$TMP_DIR/tool-bin"
HOME_DIR="$TMP_DIR/home"
mkdir -p "$FAKE_BIN" "$HOME_DIR"
for command_name in uname git tmux pi node npm npx nvim lazygit; do
  cat >"$FAKE_BIN/$command_name" <<EOF
#!/usr/bin/env bash
case "$command_name" in
  uname) echo Darwin ;;
  pi) echo "\${TEST_PI_VERSION:-$PI_MINIMUM}" ;;
  tmux) echo "tmux \${TEST_TMUX_VERSION:-${TMUX_MINIMUM}a}" ;;
  node) echo v22.19.0 ;;
  *) exit 0 ;;
esac
EOF
  chmod +x "$FAKE_BIN/$command_name"
done
# Setup runs real Node scripts; only the version probe is faked.
cat >"$FAKE_BIN/node" <<EOF
#!/usr/bin/env bash
[ "\${1:-}" = --version ] && { echo v22.19.0; exit 0; }
exec "$(command -v node)" "\$@"
EOF
chmod +x "$FAKE_BIN/node"
cat >"$FAKE_BIN/playwright" <<'EOF'
#!/usr/bin/env bash
[ "${1:-}" = install ] && [ "${2:-}" = --list ] && printf '/cache/ms-playwright/chromium-1234\n'
EOF
chmod +x "$FAKE_BIN/playwright"

# Never mutate the host Homebrew installation. Stand in only for distribution;
# use the real native binary, including its capability contract and hooks.
export DEV_NATIVE_BINARY="${DEV_NATIVE_BINARY:-$HOME/.local/opt/dev/bin/dev}"
[[ "$DEV_NATIVE_BINARY" = /* && -x "$DEV_NATIVE_BINARY" ]] || fail 'set DEV_NATIVE_BINARY to a compatible absolute executable'
cat >"$FAKE_BIN/brew" <<'EOF'
#!/bin/bash
set -eu
prefix="$HOME/fake brew/opt/dev"
case "$*" in
  '--prefix --installed trogers1/tap/dev')
    [ -x "$prefix/bin/dev" ] || exit 1
    printf '%s\n' "$prefix" ;;
  'install trogers1/tap/dev')
    mkdir -p "$prefix/bin"
    ln -s "$DEV_NATIVE_BINARY" "$prefix/bin/dev" ;;
  *) exit 2 ;;
esac
EOF
chmod +x "$FAKE_BIN/brew"
run_shared() {
  HOME="$HOME_DIR" PATH="$FAKE_BIN:$PATH" PLAYWRIGHT_BIN="$FAKE_BIN/playwright" "$REPO_DIR/setup.sh" "$@"
}
run_personal() {
  HOME="$HOME_DIR" PATH="$FAKE_BIN:$PATH" "$REPO_DIR/setup-personal.sh" "$@"
}

# Generated Claude/Pi agent config matches its shared sources.
node "$REPO_DIR/scripts/generate-agent-config.mjs" --check

# Version preflight fails before writing configuration.
if TEST_PI_VERSION=0.85.0 run_shared >/dev/null 2>&1; then fail 'accepted obsolete Pi'; fi
if TEST_PI_VERSION=1.2.9 run_shared >/dev/null 2>&1; then fail 'accepted Pi below minimum'; fi
if TEST_TMUX_VERSION=3.4 run_shared >/dev/null 2>&1; then fail 'accepted tmux without CSI-u format'; fi
assert_absent "$HOME_DIR/.pi"

# A preview must neither install Homebrew packages nor select a binary.
native="$HOME_DIR/.local/opt/dev/bin/dev"
formula="$HOME_DIR/fake brew/opt/dev/bin/dev"
run_shared --dry-run >/dev/null
assert_absent "$native"
assert_absent "$formula"

# Shared install owns only its explicit resources and preserves user profiles.
mkdir -p "$HOME_DIR/.pi/agent/pi-guard" "$HOME_DIR/bin"
printf 'user profile\n' >"$HOME_DIR/.pi/agent/pi-guard/profiles.jsonc"
printf 'user pi command\n' >"$HOME_DIR/bin/pi"
ln -s "$REPO_DIR/home/.pi/agent/skills" "$HOME_DIR/.pi/agent/skills"
run_shared >/dev/null
run_shared --verify >/dev/null
assert_equals "$(readlink "$native")" "$formula"
assert_equals "$(HOME="$HOME_DIR" "$HOME_DIR/bin/dev" version --json)" "$("$DEV_NATIVE_BINARY" version --json)"
# Switching is explicit, persists across setup, and rejects incompatible builds
# before changing the working link. Simulate an older build by removing features.
outdated="$TMP_DIR/old-dev"
printf '#!/bin/bash\n' >"$outdated"
"$DEV_NATIVE_BINARY" version --json | python3 -c '
import json, shlex, sys
data = json.load(sys.stdin)
data["capabilities"] = []
print("printf %s " + shlex.quote(json.dumps(data)))
' >>"$outdated"
chmod +x "$outdated"
if run_shared --dev-binary "$outdated" >/dev/null 2>&1; then fail 'accepted missing capabilities'; fi
assert_equals "$(readlink "$native")" "$formula"
run_shared --dev-binary "$DEV_NATIVE_BINARY" >/dev/null
run_shared >/dev/null
assert_equals "$(readlink "$native")" "$DEV_NATIVE_BINARY"
run_shared --dev-homebrew >/dev/null
assert_equals "$(readlink "$native")" "$formula"
rm "$formula"
ln -s "$outdated" "$formula"
if run_shared --verify >/dev/null 2>&1; then fail 'verify missed incompatible formula'; fi
if run_shared >/dev/null 2>&1; then fail 'setup ignored incompatible formula'; fi
rm "$formula"
ln -s "$DEV_NATIVE_BINARY" "$formula"
assert_absent "$HOME_DIR/.pi/agent/skills"
assert_equals "$(readlink "$HOME_DIR/.pi/agent/packages/pi-claude")" "$REPO_DIR/home/.pi/agent/packages/pi-claude"
assert_absent "$HOME_DIR/.pi/agent/claude-bridge.json"
# Bootstrap is explicit and never authenticates Claude or installs host peers.
bootstrap_plan="$(run_shared --dry-run --bootstrap-pi-deps)"
grep -Fq 'pi-claude && npm ci --ignore-scripts --legacy-peer-deps)' <<<"$bootstrap_plan" || fail 'bridge bootstrap did not suppress scripts/host peers'
assert_equals "$(readlink "$HOME_DIR/.agents/skills")" "$REPO_DIR/home/.agents/skills"
assert_equals "$(readlink "$HOME_DIR/.pi/agent/model-profiles.json")" "$REPO_DIR/home/.agents/model-profiles.json"
assert_equals "$(readlink "$HOME_DIR/.claude/skills")" "$REPO_DIR/home/.claude/skills"
assert_exists "$HOME_DIR/.claude/skills/review-flow/SKILL.md"
assert_exists "$HOME_DIR/.claude/skills/code/SKILL.md"
assert_exists "$HOME_DIR/.claude/agents/scout.md"
assert_equals "$(readlink "$HOME_DIR/.pi/agent/extensions/dev-session.ts")" "$REPO_DIR/home/.pi/agent/extensions/dev-session.ts"
# Personal instructions and whole-file Claude settings stay out of the shared install.
assert_absent "$HOME_DIR/.claude/CLAUDE.md"
assert_absent "$HOME_DIR/.pi/agent/AGENTS.md"
[ -f "$HOME_DIR/.claude/settings.json" ] && [ ! -L "$HOME_DIR/.claude/settings.json" ] || fail 'shared setup linked Claude settings instead of adding hooks'

# The installed hook command expands known +markers and reports unknown ones.
hook_command="$(python3 -c 'import json, sys; print(json.load(open(sys.argv[1]))["hooks"]["UserPromptSubmit"][0]["hooks"][0]["command"])' "$HOME_DIR/.claude/settings.json")"
run_hook() { printf '{"prompt":"%s"}' "$1" | HOME="$HOME_DIR" bash -c "$hook_command"; }
run_hook 'tidy this +code' | grep -Fq '# Code Style' || fail 'hook did not expand +code'
run_hook 'tidy this +cod' | grep -Fq 'Unknown snippet marker(s): +cod' || fail 'hook did not report an unknown marker'
assert_equals "$(run_hook 'c++ and a+b')" ''

# The installed worktree hooks create a dev-layout worktree, print only its
# path, and remove it again. They need real git, so tmux alone is faked here.
settings_command() { python3 -c 'import json, sys; print(json.load(open(sys.argv[1]))["hooks"][sys.argv[2]][0]["hooks"][0]["command"])' "$HOME_DIR/.claude/settings.json" "$1"; }
create_command="$(settings_command WorktreeCreate)"
remove_command="$(settings_command WorktreeRemove)"
record_command="$(settings_command SessionStart)"
# The installed metadata hook ignores agents outside tmux without creating state.
printf '{"hook_event_name":"SessionStart","source":"startup","session_id":"test"}' | HOME="$HOME_DIR" bash -c "$record_command"
assert_absent "$XDG_STATE_HOME/dev/sessions.json"
HOOK_BIN="$TMP_DIR/hook-bin"
HOOK_REPO="$(mkdir -p "$TMP_DIR/hook-repos/proj" && cd "$TMP_DIR/hook-repos/proj" && pwd -P)"
mkdir -p "$HOOK_BIN"
# Native session creation queries the real pane and server identities.
printf '#!/bin/bash\nexec "%s" -L "%s" -f /dev/null "$@"\n' "$(command -v tmux)" "$SOCKET" >"$HOOK_BIN/tmux"
chmod +x "$HOOK_BIN/tmux"
run_worktree_hook() { HOME="$HOME_DIR" PATH="$HOOK_BIN:$PATH" GIT_CONFIG_GLOBAL=/dev/null bash -c "$1"; }
git -C "$HOOK_REPO" init -q -b main
git -C "$HOOK_REPO" -c user.name=t -c user.email=t@example.com commit -q --allow-empty -m init
: >"$HOOK_REPO/.worktree-init.sh"
created_path="$(printf '{"name":"hooked","cwd":"%s"}' "$HOOK_REPO" | run_worktree_hook "$create_command" 2>/dev/null)"
assert_equals "$created_path" "$(dirname "$HOOK_REPO")/proj-worktrees/hooked"
printf '{"worktree_path":"%s"}' "$created_path" | run_worktree_hook "$remove_command" >/dev/null 2>&1
assert_absent "$created_path"

# Shared setup owns only the repo's hooks inside a user's Claude settings.
edit_settings() { python3 -c "import json, sys; p = sys.argv[1]; s = json.load(open(p)); $1; json.dump(s, open(p, 'w'))" "$HOME_DIR/.claude/settings.json"; }
add_user_stop_hook() { edit_settings 's["theme"] = "light"; s["hooks"]["Stop"].append({"hooks": [{"type": "command", "command": "user-stop"}]})'; }
add_user_stop_hook
run_shared --verify >/dev/null
edit_settings 'del s["hooks"]["WorktreeRemove"]'
if run_shared --verify >/dev/null 2>&1; then fail 'verify missed a missing shared Claude hook'; fi
if run_shared --non-interactive >/dev/null 2>&1; then fail 'Claude settings were edited noninteractively'; fi
rm "$HOME_DIR/.claude/settings.json"
run_shared >/dev/null
assert_equals "$(cat "$HOME_DIR/.pi/agent/pi-guard/profiles.jsonc")" 'user profile'
assert_equals "$(cat "$HOME_DIR/bin/pi")" 'user pi command'
assert_exists "$HOME_DIR/bin/dev"
assert_exists "$HOME_DIR/bin/tmux-status-action"
assert_absent "$HOME_DIR/bin/dnew"

# Verification is derived from every declared category and exact block content.
rm "$HOME_DIR/.pi/agent/packages/pi-usage"
if run_shared --verify >/dev/null 2>&1; then fail 'verify missed package drift'; fi
ln -s "$REPO_DIR/home/.pi/agent/packages/pi-usage" "$HOME_DIR/.pi/agent/packages/pi-usage"
printf 'drifted wrapper\n' >"$HOME_DIR/bin/tmux-status-action"
if run_shared --verify >/dev/null 2>&1; then fail 'verify missed wrapper drift'; fi
rm "$HOME_DIR/bin/tmux-status-action"
run_shared >/dev/null
# Pi stops at startup without its model profiles, so verify owns that link.
rm "$HOME_DIR/.pi/agent/model-profiles.json"
if run_shared --verify >/dev/null 2>&1; then fail 'verify missed the model profiles link'; fi
run_shared >/dev/null
python3 - "$HOME_DIR/.zshrc" <<'PY'
from pathlib import Path
import sys
path = Path(sys.argv[1])
path.write_text(path.read_text().replace('export PATH="$HOME/bin:$PATH"', 'export PATH="/drifted"'))
PY
if run_shared --verify >/dev/null 2>&1; then fail 'verify missed managed-block drift'; fi
# Reinstall replaces the drifted block only after preserving the old file.
rm -f "$HOME_DIR/.zshrc.bak"
# Noninteractive correctly refuses the required update; restore the known install for lifecycle testing.
if run_shared --non-interactive >/dev/null 2>&1; then fail 'drifted block was replaced noninteractively'; fi
rm "$HOME_DIR/.zshrc"
run_shared >/dev/null
add_user_stop_hook
run_shared --uninstall >/dev/null
assert_absent "$HOME_DIR/.pi/agent/settings.json"
assert_absent "$HOME_DIR/.pi/agent/packages/pi-claude"
assert_absent "$HOME_DIR/.pi/agent/model-profiles.json"
assert_absent "$HOME_DIR/.claude/skills"
assert_absent "$HOME_DIR/bin/dev"
assert_equals "$(python3 -c 'import json, sys; print(json.dumps(json.load(open(sys.argv[1])), sort_keys=True))' "$HOME_DIR/.claude/settings.json")" \
  '{"hooks": {"Stop": [{"hooks": [{"command": "user-stop", "type": "command"}]}]}, "theme": "light"}'
rm "$HOME_DIR/.claude/settings.json"
assert_equals "$(cat "$HOME_DIR/.pi/agent/pi-guard/profiles.jsonc")" 'user profile'
rm "$HOME_DIR/.pi/agent/pi-guard/profiles.jsonc"

# Personal preflight examines all conflicts before creating the first link.
rm -f "$HOME_DIR/.zshrc" "$HOME_DIR/.tmux.conf"
printf 'foreign zsh\n' >"$HOME_DIR/.zshrc"
printf 'existing backup\n' >"$HOME_DIR/.zshrc.bak"
if run_personal --non-interactive >/dev/null 2>&1; then fail 'personal conflict unexpectedly succeeded'; fi
assert_absent "$HOME_DIR/.bash_profile"
assert_equals "$(cat "$HOME_DIR/.zshrc")" 'foreign zsh'
rm "$HOME_DIR/.zshrc" "$HOME_DIR/.zshrc.bak"

run_personal >/dev/null
run_personal --verify >/dev/null
assert_equals "$(readlink "$HOME_DIR/.zshrc")" "$REPO_DIR/home/.zshrc"
assert_equals "$(readlink "$HOME_DIR/.config/nvim")" "$REPO_DIR/xdg/nvim"
assert_equals "$(readlink "$HOME_DIR/.pi/agent/pi-guard/profiles.jsonc")" "$REPO_DIR/home/.pi/agent/pi-guard/profiles.jsonc"
assert_equals "$(readlink "$HOME_DIR/.pi/agent/pi-guard/prompts")" "$REPO_DIR/home/.pi/agent/pi-guard/prompts"
# One personal instructions file serves both agents.
assert_equals "$(readlink "$HOME_DIR/.claude/CLAUDE.md")" "$REPO_DIR/home/.agents/AGENTS.md"
assert_equals "$(readlink "$HOME_DIR/.pi/agent/AGENTS.md")" "$REPO_DIR/home/.agents/AGENTS.md"
assert_equals "$(readlink "$HOME_DIR/.claude/settings.json")" "$REPO_DIR/home/.claude/settings.json"
# Shared setup recognizes personal shell and Claude settings links and never edits their repository targets.
zsh_before="$(cksum "$REPO_DIR/home/.zshrc")"
tmux_before="$(cksum "$REPO_DIR/home/.tmux.conf")"
claude_settings_before="$(cksum "$REPO_DIR/home/.claude/settings.json")"
run_shared >/dev/null
run_shared --verify >/dev/null
status_output="$(run_shared --status)"
grep -Fq "personal link: shared Claude hooks are provided by $HOME_DIR/.claude/settings.json" <<<"$status_output" || fail "status did not report personal Claude settings: $status_output"
assert_equals "$(cksum "$REPO_DIR/home/.zshrc")" "$zsh_before"
assert_equals "$(cksum "$REPO_DIR/home/.tmux.conf")" "$tmux_before"
assert_equals "$(cksum "$REPO_DIR/home/.claude/settings.json")" "$claude_settings_before"
run_personal --uninstall >/dev/null
assert_absent "$HOME_DIR/.config/nvim"

# Exact wrapper and block ownership includes executable mode and unique markers.
chmod -x "$HOME_DIR/bin/dev"
if run_shared --verify >/dev/null 2>&1; then fail 'verify accepted a non-executable wrapper'; fi
chmod +x "$HOME_DIR/bin/dev"
printf '\n' >>"$HOME_DIR/bin/dev"
if run_shared --verify >/dev/null 2>&1; then fail 'verify accepted trailing wrapper bytes'; fi
rm "$HOME_DIR/bin/dev"
run_shared >/dev/null
run_shared >/dev/null
printf '%s\nduplicate\n%s\n' '# >>> setup shared zsh >>>' '# <<< setup shared zsh <<<' >>"$HOME_DIR/.zshrc"
if run_shared --verify >/dev/null 2>&1; then fail 'verify accepted duplicate managed block markers'; fi
rm "$HOME_DIR/.zshrc"
run_shared >/dev/null
# An arbitrary later .bak is never promoted during uninstall.
printf 'foreign backup\n' >"$HOME_DIR/bin/dev.bak"
BLOCK_BACKUP_TARGET="$TMP_DIR/external-zsh-backup"
printf 'external backup\n' >"$BLOCK_BACKUP_TARGET"
rm -f "$HOME_DIR/.zshrc.bak"
ln -s "$BLOCK_BACKUP_TARGET" "$HOME_DIR/.zshrc.bak"
run_shared --uninstall >/dev/null
assert_absent "$HOME_DIR/bin/dev"
assert_equals "$(cat "$HOME_DIR/bin/dev.bak")" 'foreign backup'
[ -L "$HOME_DIR/.zshrc.bak" ] || fail 'block backup symlink was promoted or removed'
assert_equals "$(cat "$BLOCK_BACKUP_TARGET")" 'external backup'

# Nested resources are never inspected through a foreign symlink ancestor.
ANCESTOR_HOME="$TMP_DIR/ancestor-home"
FOREIGN_PACKAGES="$TMP_DIR/foreign-packages"
mkdir -p "$ANCESTOR_HOME/.pi/agent" "$FOREIGN_PACKAGES"
printf 'sentinel\n' >"$FOREIGN_PACKAGES/pi-usage"
ln -s "$FOREIGN_PACKAGES" "$ANCESTOR_HOME/.pi/agent/packages"
if HOME="$ANCESTOR_HOME" PATH="$FAKE_BIN:$PATH" PLAYWRIGHT_BIN="$FAKE_BIN/playwright" "$REPO_DIR/setup.sh" >/dev/null 2>&1; then
  fail 'shared setup accepted a foreign symlink ancestor'
fi
assert_equals "$(cat "$FOREIGN_PACKAGES/pi-usage")" sentinel

# Personal lifecycle operations also reject linked target ancestors.
PERSONAL_ANCESTOR_HOME="$TMP_DIR/personal-ancestor-home"
PERSONAL_FOREIGN_CONFIG="$TMP_DIR/personal-foreign-config"
mkdir -p "$PERSONAL_ANCESTOR_HOME" "$PERSONAL_FOREIGN_CONFIG"
ln -s "$PERSONAL_FOREIGN_CONFIG" "$PERSONAL_ANCESTOR_HOME/.config"
ln -s "$REPO_DIR/xdg/nvim" "$PERSONAL_FOREIGN_CONFIG/nvim"
if HOME="$PERSONAL_ANCESTOR_HOME" PATH="$FAKE_BIN:$PATH" "$REPO_DIR/setup-personal.sh" --uninstall >/dev/null 2>&1; then
  fail 'personal uninstall accepted a foreign symlink ancestor'
fi
[ -L "$PERSONAL_FOREIGN_CONFIG/nvim" ] || fail 'personal uninstall removed an external link'

# Migration validates every file and backup before splitting the guard link.
BAD_HOME="$TMP_DIR/bad-legacy-home"
mkdir -p "$BAD_HOME/.pi/agent"
ln -s "$REPO_DIR/home/.pi/agent/pi-guard" "$BAD_HOME/.pi/agent/pi-guard"
printf '%s\nunterminated\n' '# >>> dev worktree shell integration >>>' >"$BAD_HOME/.zshrc"
if HOME="$BAD_HOME" "$REPO_DIR/scripts/setup/migrate-legacy.sh" >/dev/null 2>&1; then fail 'migration accepted malformed markers'; fi
[ -L "$BAD_HOME/.pi/agent/pi-guard" ] || fail 'malformed migration partially split guard link'
printf '%s\n' '# >>> dev worktree shell integration <<<' >"$BAD_HOME/.zshrc"
if HOME="$BAD_HOME" "$REPO_DIR/scripts/setup/migrate-legacy.sh" >/dev/null 2>&1; then fail 'migration accepted crossed marker syntax'; fi
[ -L "$BAD_HOME/.pi/agent/pi-guard" ] || fail 'crossed marker migration partially split guard link'
printf '%s\nold\n%s\n' '# >>> dev worktree shell integration >>>' '# <<< dev worktree shell integration <<<' >"$BAD_HOME/.zshrc"
printf '%s\nold\n%s\n' '# >>> dev worktree config >>>' '# <<< dev worktree config <<<' >"$BAD_HOME/.tmux.conf"
printf 'occupied\n' >"$BAD_HOME/.tmux.conf.legacy.bak"
if HOME="$BAD_HOME" "$REPO_DIR/scripts/setup/migrate-legacy.sh" >/dev/null 2>&1; then fail 'migration overwrote an existing backup'; fi
[ -L "$BAD_HOME/.pi/agent/pi-guard" ] || fail 'backup conflict partially split guard link'
grep -Fq 'dev worktree shell integration' "$BAD_HOME/.zshrc" || fail 'backup conflict partially edited zsh'

MIGRATION_ANCESTOR_HOME="$TMP_DIR/migration-ancestor-home"
MIGRATION_EXTERNAL_BIN="$TMP_DIR/migration-external-bin"
mkdir -p "$MIGRATION_ANCESTOR_HOME" "$MIGRATION_EXTERNAL_BIN"
ln -s "$MIGRATION_EXTERNAL_BIN" "$MIGRATION_ANCESTOR_HOME/bin"
printf 'external wrapper\n' >"$MIGRATION_EXTERNAL_BIN/dnew"
if HOME="$MIGRATION_ANCESTOR_HOME" "$REPO_DIR/scripts/setup/migrate-legacy.sh" >/dev/null 2>&1; then
  fail 'migration accepted a linked bin ancestor'
fi
assert_equals "$(cat "$MIGRATION_EXTERNAL_BIN/dnew")" 'external wrapper'

# Legacy state is rejected without mutation, then migrated explicitly.
LEGACY_HOME="$TMP_DIR/legacy-home"
mkdir -p "$LEGACY_HOME/.pi/agent" "$LEGACY_HOME/bin"
ln -s "$REPO_DIR/home/.pi/agent/pi-guard" "$LEGACY_HOME/.pi/agent/pi-guard"
printf '%s\nold\n%s\n' '# >>> dev worktree shell integration >>>' '# <<< dev worktree shell integration <<<' >"$LEGACY_HOME/.zshrc"
printf '%s\nold\n%s\n' '# >>> dev worktree config >>>' '# <<< dev worktree config <<<' >"$LEGACY_HOME/.tmux.conf"
cat >"$LEGACY_HOME/bin/dnew" <<EOF
#!/bin/bash
set -euo pipefail

# Wrapper script so the real command runs from the repo path,
# which keeps shared helper sourcing simple and symlink-free.
exec "$REPO_DIR/tmux_and_worktrees/bin/dnew" "\$@"
EOF
profile_before="$(cksum "$REPO_DIR/home/.pi/agent/pi-guard/profiles.jsonc")"
if HOME="$LEGACY_HOME" PATH="$FAKE_BIN:$PATH" PLAYWRIGHT_BIN="$FAKE_BIN/playwright" "$REPO_DIR/setup.sh" >/dev/null 2>&1; then
  fail 'shared setup accepted legacy state'
fi
[ -L "$LEGACY_HOME/.pi/agent/pi-guard" ] || fail 'legacy detection mutated the guard link'
HOME="$LEGACY_HOME" "$REPO_DIR/scripts/setup/migrate-legacy.sh" >/dev/null
[ ! -L "$LEGACY_HOME/.pi/agent/pi-guard" ] || fail 'migration did not split the guard link'
assert_exists "$LEGACY_HOME/.pi/agent/pi-guard/profiles.jsonc"
assert_absent "$LEGACY_HOME/bin/dnew"
assert_exists "$LEGACY_HOME/.zshrc.legacy.bak"
grep -Fq 'dev worktree' "$LEGACY_HOME/.zshrc" && fail 'legacy zsh block remained'
assert_equals "$(cksum "$REPO_DIR/home/.pi/agent/pi-guard/profiles.jsonc")" "$profile_before"

# Empty legacy profiles are files too and must survive the split.
MIGRATION_REPO="$TMP_DIR/migration-repo"
EMPTY_HOME="$TMP_DIR/empty-profile-home"
mkdir -p "$MIGRATION_REPO/scripts/setup" "$MIGRATION_REPO/home/.pi/agent/pi-guard" "$EMPTY_HOME/.pi/agent"
cp "$REPO_DIR/scripts/setup/migrate-legacy.sh" "$MIGRATION_REPO/scripts/setup/migrate-legacy.sh"
: >"$MIGRATION_REPO/home/.pi/agent/pi-guard/profiles.jsonc"
ln -s "$MIGRATION_REPO/home/.pi/agent/pi-guard" "$EMPTY_HOME/.pi/agent/pi-guard"
HOME="$EMPTY_HOME" "$MIGRATION_REPO/scripts/setup/migrate-legacy.sh" >/dev/null
[ -f "$EMPTY_HOME/.pi/agent/pi-guard/profiles.jsonc" ] || fail 'empty profile file was lost'
[ ! -s "$EMPTY_HOME/.pi/agent/pi-guard/profiles.jsonc" ] || fail 'empty profile file changed'

bash "$REPO_DIR/tests/setup-managed-pi.test.sh"
bash "$REPO_DIR/tests/managed-pi-path.test.sh"
printf 'setup tests passed\n'
