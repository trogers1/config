# Source only after setting an isolated HOME. The dispatcher (no fallback)
# and Claude hooks resolve the native CLI through this link, so it is required.
# Callers resolve DEV_NATIVE_BINARY before isolating HOME, defaulting to the
# installed "$HOME/.local/opt/dev/bin/dev" of the real HOME.
[[ -n "${DEV_NATIVE_BINARY:-}" && "$DEV_NATIVE_BINARY" = /* && -x "$DEV_NATIVE_BINARY" ]] || {
    printf 'DEV_NATIVE_BINARY must be an absolute executable path (got %q); install dev or set it\n' "${DEV_NATIVE_BINARY:-}" >&2
    exit 1
}
mkdir -p "$HOME/.local/opt/dev/bin"
ln -s "$DEV_NATIVE_BINARY" "$HOME/.local/opt/dev/bin/dev"
