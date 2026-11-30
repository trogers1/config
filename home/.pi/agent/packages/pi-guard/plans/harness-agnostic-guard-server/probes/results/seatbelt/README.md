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
