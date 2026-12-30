//! Running one `ExecSpec`.
//!
//! `guard-exec` replaces itself with `sandbox-exec` (`execve`), which applies
//! the profile and replaces itself with the command. There is no supervising
//! parent, so there is nothing to forward: SIGINT, SIGTERM and SIGHUP sent to
//! `guard-exec`'s pid reach the command itself, the command's exit status is
//! the status the caller waits on, and a command killed by a signal is seen
//! as killed by that signal (which a shell reports as 128+n). A supervising
//! parent would add a second process, a signal-forwarding race window, and a
//! translated exit status, for no gain. The pid and its start time also stay
//! the same across the exec, so the daemon's ancestry checks (D30) still
//! identify the process it issued the ticket to.
//!
//! Rust's `exec` restores SIGPIPE's default disposition and clears the
//! signal mask before `execve`, so the command does not inherit the Rust
//! runtime's ignored SIGPIPE.

use crate::sandbox::{HostError, resolved_session_root, sandbox_exec_command};
use guard_sbpl::{CompileError, CompileInput, ExecSpec, NodeRealpath, Sbpl, compile};
use std::convert::Infallible;
use std::fmt;
use std::os::unix::process::CommandExt;
use std::process::Command;

pub struct RunInput<'a> {
    pub spec: &'a ExecSpec,
}

/// A spec compiled for this process, ready to exec.
pub struct Prepared {
    pub profile: Sbpl,
    command: Command,
}

#[derive(Debug)]
pub enum RunError {
    Compile(CompileError),
    Host(HostError),
    /// `chdir` into the spec's working directory failed.
    Cwd {
        cwd: String,
        message: String,
    },
    /// `execve` of `sandbox-exec` failed.
    Exec {
        message: String,
    },
}

impl RunError {
    pub fn code(&self) -> &'static str {
        match self {
            RunError::Compile(error) => error.code(),
            RunError::Host(error) => error.code(),
            RunError::Cwd { .. } => "cwd_unavailable",
            RunError::Exec { .. } => "exec_failed",
        }
    }
}

impl fmt::Display for RunError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            RunError::Compile(error) => error.fmt(f),
            RunError::Host(error) => error.fmt(f),
            RunError::Cwd { cwd, message } => write!(f, "cannot enter cwd {cwd:?}: {message}"),
            RunError::Exec { message } => write!(f, "cannot exec sandbox-exec: {message}"),
        }
    }
}

impl std::error::Error for RunError {}

impl From<CompileError> for RunError {
    fn from(error: CompileError) -> Self {
        RunError::Compile(error)
    }
}

impl From<HostError> for RunError {
    fn from(error: HostError) -> Self {
        RunError::Host(error)
    }
}

/// Enter the spec's cwd and compile its profile against the spec's home and
/// its resolved session root, as sandbox-runtime compiles against its own
/// home and `process.cwd()` (Pi's, the session root). The
/// command inherits this process's environment with the spec's overlay set
/// over it, and nothing else.
pub fn prepare(input: &RunInput<'_>) -> Result<Prepared, RunError> {
    let spec = input.spec;
    spec.validate().map_err(CompileError::from)?;
    std::env::set_current_dir(&spec.cwd).map_err(|error| RunError::Cwd {
        cwd: spec.cwd.clone(),
        message: error.to_string(),
    })?;
    let resolved_session_root = resolved_session_root(&spec.session_root)?;
    let profile = compile(&CompileInput {
        spec,
        resolved_session_root: &resolved_session_root,
        resolver: &NodeRealpath,
    })?;
    let mut command = sandbox_exec_command(profile.as_str(), &spec.argv);
    command.envs(spec.env.variables());
    Ok(Prepared { profile, command })
}

/// Compile `spec` and replace this process with the sandboxed command.
/// Returns only on failure.
pub fn run(input: &RunInput<'_>) -> Result<Infallible, RunError> {
    let Prepared { mut command, .. } = prepare(input)?;
    let error = command.exec();
    Err(RunError::Exec {
        message: error.to_string(),
    })
}
