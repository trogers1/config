# Seatbelt startup self-check (B6), 2026-11-06

Phase 1 step 7. `probes/seatbelt/selfcheck.sh` is the reference
implementation that Phase 4's `guard-exec` reproduces (in Rust) before it
serves any command. The daemon refuses Bash execution, and reports why, until
the check passes; there is no unsandboxed fallback.

## Checks

| ID  | Check                                                                                                                                                            | Catches                                                   |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- |
| S1  | `/usr/bin/sandbox-exec` exists; a trivial `(allow default)` profile applies, exit 0                                                                              | removal of `sandbox-exec`; nesting under another Seatbelt |
| S2  | the Guard profile (allow default + `deny file-write*` on the Guard path) applies                                                                                 | profile-language changes                                  |
| S3  | under it, a write to the Guard path fails with EPERM and leaves no file; also through a symlink planted in an allowed directory, and by `mv` into the Guard path | a profile that applies but does not deny                  |
| S4  | under it, a write to an allowed path succeeds                                                                                                                    | a broken sandbox that makes S3 pass vacuously             |
| S5  | a grandchild of the sandboxed process cannot write the Guard path                                                                                                | loss of inheritance by descendants                        |

Each S3/S5 command writes a `ran` marker to an allowed path before its
denied write, and a check passes only if that marker exists, so a sandbox that
fails to apply cannot pass them. Phase 4 applies its real generated
`guard-exec` profile in S2–S5, not this minimal one, so S2 also catches
regressions in Guard's own profile.

Paths are resolved with `pwd -P` first, since Seatbelt matches resolved paths
(`/private/var/…`, not `/var/…`). Run it at daemon start, after a macOS
update is detected, and on `guard doctor`; also re-run S1 when `sandbox-exec`
exits 71 at execution time.

## Results

- `selfcheck-host.txt`: outside any agent sandbox, macOS 27.2 (26B123): all
  checks pass, `SELF-CHECK OK`, exit 0.
- `selfcheck-nested.txt`: inside Claude Code's Bash Seatbelt sandbox: S1 and
  S2 fail with `sandbox-exec: sandbox_apply: Operation not permitted`
  (exit 71), S3–S5 are not attempted, and the check fails closed (exit 1).
- `selfcheck-negative-control.txt`: with the
  `deny file-write*` line removed from the profile, S3 and S5 FAIL (`ran=yes`,
  file present) while S1, S2, and S4 pass, so the deny checks detect a profile
  that applies but does not deny.

An earlier version of the script let S3 and S5 pass when `sandbox-exec`
failed to apply: S3 matched `sandbox_apply: Operation not permitted`, and the
symlink, rename, and child checks only tested that no file appeared. Both
reviewers caught it. Each S3/S5 command now writes a `ran` marker to an
allowed path first, S3 rejects `sandbox_apply` errors, and S3–S5 are skipped
(as failures) once S1 or S2 fails.

Seatbelt does not nest (re-confirmed), so `guard-exec` must run outside any
other Seatbelt profile. For Claude Code with `sandbox.enabled`, Guard's rewrite
sets `dangerouslyDisableSandbox: true`, which works unless
`allowUnsandboxedCommands: false` (Claude results, H9). For Codex, see the
Codex results.

## `guard-exec` overhead (P7), 2026-12-07

Phase 4 step 6. `probes/seatbelt/guard-exec-overhead.mjs` times
`guard-exec --spec-file <spec>` (release build with the test-only
`test-spec-file` feature) against plain `sandbox-exec -p <profile> --
/usr/bin/true` with the profile `guard-exec --print-sbpl` compiles for the
same spec. The spec is `builtin:default` as `resolveSandbox` translates it for
a temp-directory workspace (39.6 KB of SBPL), argv `/usr/bin/true`. 300
alternating runs after 20 warm-ups, from Node `spawnSync`, outside any agent
sandbox, macOS 27.2.1 on an Apple M5.

| Command                   | p50 (ms) | p95 (ms) |
| ------------------------- | -------- | -------- |
| `sandbox-exec`            | 21.86    | 30.35    |
| `guard-exec`              | 27.52    | 37.61    |
| paired overhead (per run) | 5.56     | 11.37    |

`guard-exec`'s own cost is about 3 ms for its spawn and exec and about 3 ms
for compiling the profile (most of it `lstat` calls for sandbox-runtime's
realpath rules). The larger finding is `sandbox-exec` itself: applying the
real generated profile costs 30.4 ms p95, against 10.3 ms for the minimal
Guard-deny profile Phase 1 measured. The `guard-exec` path therefore exceeds
its ≤ 25 ms p95 allocation before the ticket round trip (about 3–5 ms) is
added. The profile's size comes from sandbox-runtime's shape, which D32
reproduces exactly (every deny root also emits move-blocking rules for each
ancestor).

### Re-measured with the realpath cache, 2026-12-09

Taylor raised the `guard-exec` p95 budget to 45 ms (D32, 2026-12-09).
`guard-sbpl` now caches realpath answers for one compile. Same procedure and
machine, at commit `7bd8d3b` (with the `ExecSpec` env overlay, session root
and log tag). `builtin:default` now compiles to 45.1 KB of SBPL: the built-in
profile itself grew on `main` (only 8 lines carry the log tag). The machine was
under load from other work (1-minute load average 6–8 on 10 cores), so the
absolute numbers are high; the paired figures are the reliable ones.

| Command                   | p50 (ms) | p95 (ms) |
| ------------------------- | -------- | -------- |
| `sandbox-exec`            | 33.09    | 39.83    |
| `guard-exec`              | 38.22    | 45.75    |
| paired overhead (per run) | 4.67     | 9.16     |

A paired comparison of builds without and with the cache (300 interleaved
runs each) puts the cache's saving at 2.1 ms p50 and 6.7 ms p95 per run, and
2.2 ms p50 for compiling alone (`--print-sbpl`, 7.6 ms to 5.3 ms). That is
more than the 1–2 ms estimated: each deny root is resolved several times.

`guard-exec` sits at the 45 ms p95 budget, before the ticket round trip, with
`sandbox-exec` alone at 39.8 ms p95. An earlier run during heavier load gave
47.9 ms p95. Applying the profile, not `guard-exec`, dominates; the budget
needs a quiet re-measurement before it is treated as met.
