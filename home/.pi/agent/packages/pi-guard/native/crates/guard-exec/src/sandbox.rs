//! What every `sandbox-exec` invocation shares: where it is, the resolved
//! session root the profile compiler needs, and the argv shape.

use std::fmt;
use std::process::Command;

/// The only `sandbox-exec` Guard runs. Never resolved through `PATH`.
pub const SANDBOX_EXEC: &str = "/usr/bin/sandbox-exec";

#[derive(Debug)]
pub enum HostError {
    /// The spec's session root cannot be resolved, or is not UTF-8.
    SessionRootUnavailable { path: String, message: String },
}

impl HostError {
    pub fn code(&self) -> &'static str {
        match self {
            HostError::SessionRootUnavailable { .. } => "session_root_unavailable",
        }
    }
}

impl fmt::Display for HostError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            HostError::SessionRootUnavailable { path, message } => {
                write!(f, "cannot resolve the session root {path:?}: {message}")
            }
        }
    }
}

impl std::error::Error for HostError {}

/// `session_root` as `getcwd(3)` would report it from there, which is what
/// sandbox-runtime's `process.cwd()` is inside Pi: `realpath(3)`.
pub fn resolved_session_root(session_root: &str) -> Result<String, HostError> {
    let unavailable = |message: String| HostError::SessionRootUnavailable {
        path: session_root.to_owned(),
        message,
    };
    let resolved =
        std::fs::canonicalize(session_root).map_err(|error| unavailable(error.to_string()))?;
    resolved
        .to_str()
        .map(str::to_owned)
        .ok_or_else(|| unavailable(format!("{resolved:?} is not UTF-8")))
}

/// `sandbox-exec -p <profile> -- argv...`, inheriting this process's
/// environment as sandbox-runtime's wrapper does. A run sets its spec's
/// overlay on the returned command.
pub fn sandbox_exec_command(profile: &str, argv: &[String]) -> Command {
    let mut command = Command::new(SANDBOX_EXEC);
    command.arg("-p").arg(profile).arg("--").args(argv);
    command
}
