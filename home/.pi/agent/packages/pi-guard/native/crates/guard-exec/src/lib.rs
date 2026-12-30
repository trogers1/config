//! `guard-exec` runs one sandboxed shell command for the pi-guard daemon
//! (D32): it compiles the command's `ExecSpec` with `guard-sbpl` and execs
//! `/usr/bin/sandbox-exec`. It also implements the B6 Seatbelt self-check.
//!
//! The daemon hands a spec over only through a single-use ticket redeemed on
//! the request socket (`exec.redeem`, in [`redeem`]). The binary accepts
//! `--self-check`, `--ticket <ticket> --socket <absolute path>`, and, only in
//! builds with the `test-spec-file` feature, `--spec-file`.

mod redeem;
mod run;
mod sandbox;
mod self_check;

pub use redeem::{REDEEM_TIMEOUT, RedeemError, RedeemInput, redeem};
pub use run::{Prepared, RunError, RunInput, prepare, run};
pub use sandbox::{HostError, SANDBOX_EXEC};
pub use self_check::{
    CheckResult, SelfCheckError, SelfCheckPaths, SelfCheckReport, check, guard_self_check_spec,
    self_check, self_check_with_spec,
};

/// The exit status for a failure inside `guard-exec` itself, before the
/// command could run (as `env(1)` uses 125). The command's own status passes
/// through unchanged, because `guard-exec` becomes the command.
pub const EXIT_GUARD_FAILURE: i32 = 125;

/// The exit status of a self-check that ran and failed, or could not run.
pub const EXIT_SELF_CHECK_FAILED: i32 = 1;
