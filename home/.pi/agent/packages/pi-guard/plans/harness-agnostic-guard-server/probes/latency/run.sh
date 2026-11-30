#!/bin/sh
# Per-call latency: hook-process spawn + one Unix-socket round trip to a
# stand-in daemon, for a Rust shim prototype, a C client, and a Node client,
# plus spawn floors and the persistent-connection (in-process adapter) case.
# Usage: sh run.sh [N]   (outside any agent sandbox)
set -eu
here=$(cd "$(dirname "$0")" && pwd)
N=${1:-200}
B=$(mktemp -d "${TMPDIR:-/tmp}/guard-latency.XXXXXX")
SOCK=$B/d.sock
NODE=${NODE:-$(command -v node)}
clang -O2 -o "$B/client" "$here/client.c"
rustc -C opt-level=3 -C strip=symbols -o "$B/client-rs" "$here/client.rs"
clang -O2 -o "$B/bench" "$here/bench.c"
printf 'int main(){return 0;}' | clang -O2 -x c -o "$B/true" -
echo "date: $(date -u +%FT%TZ)"
echo "host: $(sysctl -n machdep.cpu.brand_string), $(sysctl -n hw.ncpu) CPUs, macOS $(sw_vers -productVersion)"
echo "load: $(sysctl -n vm.loadavg)"
echo "node: $NODE $("$NODE" --version); clang: $(clang --version | head -1); $(rustc --version)"
echo "rust shim size: $(stat -f %z "$B/client-rs") bytes; C client: $(stat -f %z "$B/client") bytes"
"$NODE" "$here/server.mjs" "$SOCK" >/dev/null &
SPID=$!
trap 'kill $SPID 2>/dev/null; rm -rf "$B"' EXIT
for _ in $(seq 1 50); do [ -S "$SOCK" ] && break; sleep 0.1; done
printf 'c-noop-spawn (floor)         '; "$B/bench" "$N" "$B/true"
printf 'rust-client+socket           '; "$B/bench" "$N" "$B/client-rs" "$SOCK"
printf 'c-client+socket              '; "$B/bench" "$N" "$B/client" "$SOCK"
printf 'sh-noop                      '; "$B/bench" "$N" /bin/sh -c 'cat >/dev/null'
printf 'python3-I-noop               '; "$B/bench" "$((N / 4))" /usr/bin/python3 -I -c 'import sys; sys.stdin.read()'
printf 'node-noop                    '; "$B/bench" "$((N / 4))" "$NODE" -e 'process.stdin.resume()'
printf 'node-client+socket           '; "$B/bench" "$((N / 4))" "$NODE" "$here/client.mjs" "$SOCK"
# Shell-wrapped rows run with an empty throwaway HOME (env -i), so the user's
# own dotfiles do not affect the measurement.
mkdir -p "$B/home"
printf 'sh -lc rust-client (Codex)   '; "$B/bench" "$N" /usr/bin/env -i HOME="$B/home" PATH=/usr/bin:/bin /bin/sh -lc "$B/client-rs $SOCK"
printf 'zsh -lc rust-client (empty HOME) '; "$B/bench" "$((N / 4))" /usr/bin/env -i HOME="$B/home" PATH=/usr/bin:/bin /bin/zsh -lc "$B/client-rs $SOCK"
printf 'env -i floor (for the rows above) '; "$B/bench" "$N" /usr/bin/env -i "$B/true"
# guard-exec shape: apply a Seatbelt profile with a Guard-path write deny, then
# run a trivial command (profile compile + apply + exec).
PROFILE="(version 1)(allow default)(deny file-write* (subpath \"$B/guard\"))"
printf 'sandbox-exec profile+true (guard-exec) '; "$B/bench" "$N" /usr/bin/sandbox-exec -p "$PROFILE" "$B/true"
printf 'persistent-node-roundtrip (Pi) '; "$NODE" "$here/persistent.mjs" "$SOCK" "$((N * 10))"
echo "load after: $(sysctl -n vm.loadavg)"
