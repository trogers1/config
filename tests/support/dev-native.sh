# Source only after setting an isolated HOME. The dispatcher and Claude
# hooks should resolve the same executable even inside test sessions.
if [[ -n "${DEV_NATIVE_BINARY:-}" ]]; then
    [[ "$DEV_NATIVE_BINARY" = /* && -x "$DEV_NATIVE_BINARY" ]] || {
        printf 'DEV_NATIVE_BINARY must be an absolute executable path\n' >&2
        exit 1
    }
    mkdir -p "$HOME/.local/opt/dev/bin"
    ln -s "$DEV_NATIVE_BINARY" "$HOME/.local/opt/dev/bin/dev"
fi
