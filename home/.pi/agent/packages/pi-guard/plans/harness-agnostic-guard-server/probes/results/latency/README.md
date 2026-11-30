# Per-call latency and budget (Phase 1 step 6), 2026-11-06, rerun 2026-11-09

`probes/latency/run.sh 500` measures one hook-process spawn plus one Unix
socket round trip to a stand-in daemon (`server.mjs`: parse a JSON line, reply
with a deny). It isolates transport and process cost; it does not include
policy evaluation. `bench.c` spawns each client with a fixed PreToolUse
payload on stdin and times spawn → exit. Raw output: `run-2026-11-06.txt`
(Apple M5, macOS 27.2, load ≈ 2, outside any agent sandbox; Node 24.15.0,
rustc 1.99.1 from Homebrew, Apple clang 21).

| Client                                            | p50      | p95      | p99      |
| ------------------------------------------------- | -------- | -------- | -------- |
| native no-op spawn (floor)                        | 2.71 ms  | 3.94 ms  | 5.89 ms  |
| **Rust shim** (`client.rs`, 361 KB) + socket      | 3.49 ms  | 4.59 ms  | 5.93 ms  |
| C client + socket                                 | 3.04 ms  | 4.30 ms  | 5.96 ms  |
| `/bin/sh` no-op                                   | 8.20 ms  | 10.19 ms | 17.28 ms |
| `sh -lc` Rust shim (a shell wrapper like Codex's) | 14.16 ms | 15.92 ms | 23.43 ms |
| `zsh -lc` Rust shim (real `HOME` dotfiles)        | 11.81 ms | 12.81 ms | 18.66 ms |
| Node no-op                                        | 35.65 ms | 40.01 ms | 47.63 ms |
| Node client + socket                              | 36.87 ms | 44.48 ms | 48.64 ms |
| Python `-I` no-op                                 | 50.10 ms | 58.02 ms | 61.65 ms |
| persistent Node connection round trip (Pi)        | 0.011 ms | 0.022 ms | 0.040 ms |

Host-side numbers from the harness probes: Codex reports HookCompleted
durations of 65.5 ms median and 89.7 ms p95 for the Python probe hook through
its shell wrapper (Codex results, `40-latency.txt`; loop-inclusive upper bound). An earlier run
under load ≈ 7 gave the same ordering (Rust and C ≈ 3–4 ms p50, Node ≈ 38 ms).

### Rerun 2026-11-09 (after review)

`run-2026-11-09.txt`, load ≈ 4. Changes: the Rust shim now has a 2 s socket
read/write deadline (D19), the shell-wrapped rows run under `env -i` with an
empty throwaway `HOME` so the user's dotfiles do not affect them, and a
`sandbox-exec` row measures the `guard-exec` profile step.

| Client                                                      | p50      | p95      |
| ----------------------------------------------------------- | -------- | -------- |
| native no-op spawn (floor)                                  | 2.17 ms  | 3.29 ms  |
| Rust shim + socket (with deadline)                          | 2.87 ms  | 4.83 ms  |
| Node client + socket                                        | 38.13 ms | 41.18 ms |
| `env -i` floor (wrapper used by the two rows below)         | 10.22 ms | 14.40 ms |
| `env -i sh -lc` Rust shim                                   | 21.43 ms | 25.27 ms |
| `env -i zsh -lc` Rust shim, empty `HOME`                    | 16.93 ms | 18.57 ms |
| `sandbox-exec` Guard-deny profile + no-op (guard-exec step) | 8.95 ms  | 10.30 ms |
| persistent Node round trip (Pi)                             | 0.011 ms | 0.017 ms |

The shell rows include the `env -i` wrapper, whose own floor here (10.22 ms
p50) is far above a native spawn (2.17 ms), so it distorts them; subtracting
p50s (sh ≈ 8 ms, zsh ≈ 4 ms over the shim) is only a rough indication and says
nothing about p95. A clean measurement sets the environment inside `bench.c`
instead of wrapping with `/usr/bin/env`; not done. The 2026-11-06 zsh row ran
with the real `HOME` dotfiles; this one does not.

## Findings

- The Rust shim costs about 0.8 ms over a bare native spawn; the socket round
  trip itself is about 0.01 ms. Spawn dominates.
- A Node shim is about 10× slower (≈ 37 ms p50) than Rust; this confirms the
  D11 choice of Rust for per-call shims.
- Codex runs every command hook as a string through a shell; command handlers
  have no argv form. The shell adds several milliseconds over the shim
  (about 11 ms p50 on 2026-11-06 with `sh -lc`; the 2026-11-09 rows are
  distorted by the `env -i` wrapper). Codex
  also offers an `mcp_tool` hook handler, which was not probed.
- Pi's in-process adapter with a persistent connection adds negligible
  transport (≈ 0.02 ms p95).

## Budget (per guarded call, added latency, p95, warm daemon)

| Harness     | Transport + process | Policy evaluation (daemon) | Total   |
| ----------- | ------------------- | -------------------------- | ------- |
| Claude Code | ≤ 10 ms             | ≤ 5 ms                     | ≤ 15 ms |
| Codex       | ≤ 25 ms             | ≤ 5 ms                     | ≤ 30 ms |
| Pi          | ≤ 1 ms              | ≤ 5 ms                     | ≤ 6 ms  |

The Codex transport line (≤ 25 ms) covers the shim plus its shell wrapper.

A Bash call rewritten to `guard-exec` adds one more spawn plus a socket fetch
of the bound spec (≈ 3–5 ms, measured as the Rust shim row) and `sandbox-exec`
profile application (10.3 ms p95, measured with a minimal Guard-deny profile;
the real generated profile is larger), budgeted at ≤ 25 ms p95 on top. The
measured parts already sum to about 15 ms p95 (4.83 + 10.30, a rough upper
sum), so this allocation is at risk until measured with the generated profile.

Which lines are measured: the transport + process column is the measured shim
and wrapper cost; Claude Code's own hook-dispatch overhead inside the CLI was
not measured (only standalone spawns), so the Claude line is an allocation
pending an in-host measurement (for example from debug-log hook timestamps).
The policy-evaluation line is an allocation, not a
measurement: Phase 3/4 must measure today's in-process gate cost (Bash, path,
custom tool) and the daemon's, and fail the budget check in CI-style perf
tests on the same host class. ASK waits are excluded; they are bounded by the
adapter's deadline (D19).
