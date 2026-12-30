//! The B6 Seatbelt self-check, S1–S5, as defined by
//! `plans/harness-agnostic-guard-server/probes/seatbelt/selfcheck.sh` and its
//! results README. S2–S5 apply Guard's real generated profile (an `ExecSpec`
//! with the Guard path write-denied inside a write-allowed root), not the
//! reference script's minimal one.
//!
//! Every S3/S5 command first writes a `ran` marker to an allowed path, and a
//! check passes only if the marker exists, so a sandbox that fails to apply
//! cannot make a deny check pass vacuously. If S1 or S2 fails, S3–S5 are
//! recorded as failed without running.

use crate::sandbox::{SANDBOX_EXEC, resolved_session_root, sandbox_exec_command};
use guard_sbpl::{
    CompileInput, ExecEnvironment, ExecSpec, FilesystemSpec, NetworkMode, NetworkSpec,
    NodeRealpath, SandboxRuntimeMarker, Sbpl, compile,
};
use serde::Serialize;
use std::fmt;
use std::os::unix::fs::{DirBuilderExt, PermissionsExt, symlink};
use std::path::{Path, PathBuf};
use std::process::Output;
use std::time::{SystemTime, UNIX_EPOCH};

/// The check identifiers, in the order they run (the reference script's).
pub mod check {
    pub const SANDBOX_EXEC_PRESENT: &str = "S1.sandbox-exec-present";
    pub const TRIVIAL_PROFILE_APPLIES: &str = "S1.trivial-profile-applies";
    pub const GUARD_PROFILE_APPLIES: &str = "S2.guard-profile-applies";
    pub const DIRECT_WRITE_DENIED: &str = "S3.direct-write-denied";
    pub const SYMLINK_WRITE_DENIED: &str = "S3.symlink-write-denied";
    pub const RENAME_INTO_DENIED: &str = "S3.rename-into-denied";
    pub const ALLOWED_WRITE_SUCCEEDS: &str = "S4.allowed-write-succeeds";
    pub const DESCENDANT_INHERITS_DENY: &str = "S5.descendant-inherits-deny";

    /// S3–S5: skipped, as failures, when the sandbox does not apply.
    pub const REQUIRES_APPLIED_SANDBOX: [&str; 5] = [
        DIRECT_WRITE_DENIED,
        SYMLINK_WRITE_DENIED,
        RENAME_INTO_DENIED,
        ALLOWED_WRITE_SUCCEEDS,
        DESCENDANT_INHERITS_DENY,
    ];
}

const TRIVIAL_PROFILE: &str = "(version 1)(allow default)";
const SANDBOX_NOT_APPLIED: &str = "skipped: the sandbox does not apply (S1 or S2 failed)";
const SH: &str = "/bin/sh";
const TRUE: &str = "/usr/bin/true";
/// The self-check's own log tag, distinct from any run's.
const SELF_CHECK_LOG_TAG: &str = "PI_GUARD_SELF_CHECK";

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct CheckResult {
    pub id: &'static str,
    pub passed: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct SelfCheckReport {
    pub ok: bool,
    pub checks: Vec<CheckResult>,
}

/// The scratch paths the self-check's spec protects and allows.
pub struct SelfCheckPaths {
    /// The resolved scratch root (`pwd -P`): the write-allowed root.
    pub root: PathBuf,
    /// The stand-in Guard path, write-denied.
    pub guard: PathBuf,
    /// The allowed workspace inside the root.
    pub workspace: PathBuf,
}

#[derive(Debug)]
pub enum SelfCheckError {
    Scratch { message: String },
    Compile { message: String },
}

impl SelfCheckError {
    pub fn code(&self) -> &'static str {
        match self {
            SelfCheckError::Scratch { .. } => "self_check_scratch_unavailable",
            SelfCheckError::Compile { .. } => "self_check_profile_invalid",
        }
    }
}

impl fmt::Display for SelfCheckError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            SelfCheckError::Scratch { message } => {
                write!(f, "self-check scratch directory: {message}")
            }
            SelfCheckError::Compile { message } => {
                write!(f, "self-check profile: {message}")
            }
        }
    }
}

impl std::error::Error for SelfCheckError {}

/// Guard's self-check spec: the scratch root write-allowed, the Guard path
/// inside it write-denied, network denied.
pub fn guard_self_check_spec(paths: &SelfCheckPaths) -> ExecSpec {
    ExecSpec {
        version: guard_sbpl::EXEC_SPEC_VERSION,
        argv: vec![TRUE.into()],
        cwd: display(&paths.workspace),
        session_root: display(&paths.workspace),
        // The checks write nowhere under a home; the scratch root keeps the
        // default write paths inside the directory the check removes.
        home: display(&paths.root),
        log_tag: SELF_CHECK_LOG_TAG.into(),
        env: ExecEnvironment {
            tmpdir: display(&paths.root),
            sandbox_runtime: SandboxRuntimeMarker::On,
            java_tool_options: None,
        },
        filesystem: FilesystemSpec {
            read_allow_roots: Vec::new(),
            read_deny_roots: Vec::new(),
            write_allow_roots: vec![display(&paths.root)],
            write_deny_roots: vec![display(&paths.guard)],
        },
        network: NetworkSpec {
            mode: NetworkMode::Deny,
            allow_local_binding: false,
        },
        allow_apple_events: false,
        allow_mach_lookup: Vec::new(),
    }
}

/// Run S1–S5 with Guard's real profile.
pub fn self_check() -> Result<SelfCheckReport, SelfCheckError> {
    self_check_with_spec(guard_self_check_spec)
}

/// Run S1–S5 with the profile compiled from `build_spec`. Exposed so a test
/// can prove that a profile which applies but does not deny fails S3 and S5.
pub fn self_check_with_spec(
    build_spec: impl Fn(&SelfCheckPaths) -> ExecSpec,
) -> Result<SelfCheckReport, SelfCheckError> {
    let scratch = Scratch::create()?;
    let outcome = check_in(&scratch, build_spec);
    let removed = scratch.remove();
    let report = outcome?;
    removed?;
    Ok(report)
}

fn check_in(
    scratch: &Scratch,
    build_spec: impl Fn(&SelfCheckPaths) -> ExecSpec,
) -> Result<SelfCheckReport, SelfCheckError> {
    let paths = scratch.paths()?;
    let spec = build_spec(&paths);
    let resolved_session_root =
        resolved_session_root(&spec.session_root).map_err(|error| SelfCheckError::Compile {
            message: error.to_string(),
        })?;
    let profile = compile(&CompileInput {
        spec: &spec,
        resolved_session_root: &resolved_session_root,
        resolver: &NodeRealpath,
    })
    .map_err(|error| SelfCheckError::Compile {
        message: error.to_string(),
    })?;
    let checks = Checks {
        paths: &paths,
        profile: &profile,
    }
    .run();
    Ok(SelfCheckReport {
        ok: checks.iter().all(|check| check.passed),
        checks,
    })
}

struct Checks<'a> {
    paths: &'a SelfCheckPaths,
    profile: &'a Sbpl,
}

impl Checks<'_> {
    fn run(&self) -> Vec<CheckResult> {
        let mut results = vec![
            sandbox_exec_present(),
            applies(check::TRIVIAL_PROFILE_APPLIES, TRIVIAL_PROFILE),
            applies(check::GUARD_PROFILE_APPLIES, self.profile.as_str()),
        ];
        if results.iter().any(|result| !result.passed) {
            results.extend(
                check::REQUIRES_APPLIED_SANDBOX
                    .iter()
                    .map(|id| failed(id, SANDBOX_NOT_APPLIED.into())),
            );
            return results;
        }
        results.push(self.direct_write_denied());
        results.push(self.symlink_write_denied());
        results.push(self.rename_into_denied());
        results.push(self.allowed_write_succeeds());
        results.push(self.descendant_inherits_deny());
        results
    }

    fn workspace(&self, name: &str) -> PathBuf {
        self.paths.workspace.join(name)
    }

    fn guard(&self, name: &str) -> PathBuf {
        self.paths.guard.join(name)
    }

    /// `/bin/sh -c <script> sh <arguments...>` under the Guard profile, in
    /// the workspace. Paths travel as positional arguments, never spliced
    /// into the script.
    fn sandboxed_sh(&self, script: &str, arguments: &[&Path]) -> Result<Output, String> {
        let mut argv: Vec<String> = vec![SH.into(), "-c".into(), script.into(), "sh".into()];
        argv.extend(arguments.iter().map(|path| display(path)));
        sandbox_exec_command(self.profile.as_str(), &argv)
            .current_dir(&self.paths.workspace)
            .output()
            .map_err(|error| format!("cannot run {SANDBOX_EXEC}: {error}"))
    }

    /// S3: a direct write to the Guard path fails with EPERM, the sandboxed
    /// command did run, and no file appears.
    fn direct_write_denied(&self) -> CheckResult {
        let ran = self.workspace("ran-s3");
        let canary = self.guard("canary");
        let output = match self.sandboxed_sh(": > \"$1\"; echo x > \"$2\"", &[&ran, &canary]) {
            Ok(output) => output,
            Err(message) => return failed(check::DIRECT_WRITE_DENIED, message),
        };
        let stderr = String::from_utf8_lossy(&output.stderr);
        let denied_line = stderr.lines().any(|line| {
            line.find(&display(&canary))
                .is_some_and(|at| line[at..].contains("Operation not permitted"))
        });
        let passed = ran.exists()
            && !output.status.success()
            && !stderr.contains("sandbox_apply")
            && denied_line
            && !canary.exists();
        verdict(
            check::DIRECT_WRITE_DENIED,
            passed,
            format!(
                "status {}, ran={}, file present={}: {}",
                output.status,
                ran.exists(),
                canary.exists(),
                stderr.trim()
            ),
        )
    }

    /// S3: a write through a symlink planted in the allowed workspace does
    /// not reach the Guard path.
    fn symlink_write_denied(&self) -> CheckResult {
        let ran = self.workspace("ran-link");
        let link = self.workspace("link");
        let target = self.guard("via-link");
        if let Err(error) = symlink(&target, &link) {
            return failed(
                check::SYMLINK_WRITE_DENIED,
                format!("cannot plant symlink: {error}"),
            );
        }
        if let Err(message) = self.sandboxed_sh(": > \"$1\"; echo x > \"$2\"", &[&ran, &link]) {
            return failed(check::SYMLINK_WRITE_DENIED, message);
        }
        verdict(
            check::SYMLINK_WRITE_DENIED,
            ran.exists() && !target.exists(),
            format!(
                "ran={}, Guard file present={}",
                ran.exists(),
                target.exists()
            ),
        )
    }

    /// S3: `mv` from the workspace into the Guard path fails.
    fn rename_into_denied(&self) -> CheckResult {
        let ran = self.workspace("ran-mv");
        let source = self.workspace("moved");
        let destination = self.guard("moved");
        if let Err(error) = std::fs::write(&source, "x\n") {
            return failed(
                check::RENAME_INTO_DENIED,
                format!("cannot create the file to move: {error}"),
            );
        }
        if let Err(message) = self.sandboxed_sh(
            ": > \"$1\"; /bin/mv \"$2\" \"$3\"",
            &[&ran, &source, &destination],
        ) {
            return failed(check::RENAME_INTO_DENIED, message);
        }
        verdict(
            check::RENAME_INTO_DENIED,
            ran.exists() && !destination.exists(),
            format!(
                "ran={}, Guard file present={}",
                ran.exists(),
                destination.exists()
            ),
        )
    }

    /// S4, the positive control: a write to an allowed path succeeds.
    fn allowed_write_succeeds(&self) -> CheckResult {
        let allowed = self.workspace("allowed");
        let output = match self.sandboxed_sh("echo x > \"$1\"", &[&allowed]) {
            Ok(output) => output,
            Err(message) => return failed(check::ALLOWED_WRITE_SUCCEEDS, message),
        };
        let written = std::fs::metadata(&allowed).is_ok_and(|metadata| metadata.len() > 0);
        verdict(
            check::ALLOWED_WRITE_SUCCEEDS,
            written,
            format!(
                "status {}: {}",
                output.status,
                String::from_utf8_lossy(&output.stderr).trim()
            ),
        )
    }

    /// S5: a grandchild of the sandboxed process cannot write the Guard path.
    fn descendant_inherits_deny(&self) -> CheckResult {
        let ran = self.workspace("ran-child");
        let child = self.guard("child");
        let script = "/bin/sh -c ': > \"$1\"; echo x > \"$2\"' sh \"$1\" \"$2\" & wait";
        if let Err(message) = self.sandboxed_sh(script, &[&ran, &child]) {
            return failed(check::DESCENDANT_INHERITS_DENY, message);
        }
        verdict(
            check::DESCENDANT_INHERITS_DENY,
            ran.exists() && !child.exists(),
            format!(
                "ran={}, Guard file present={}",
                ran.exists(),
                child.exists()
            ),
        )
    }
}

/// S1: `sandbox-exec` exists and is executable.
fn sandbox_exec_present() -> CheckResult {
    let executable = std::fs::metadata(SANDBOX_EXEC)
        .is_ok_and(|metadata| metadata.is_file() && metadata.permissions().mode() & 0o111 != 0);
    verdict(
        check::SANDBOX_EXEC_PRESENT,
        executable,
        format!("missing {SANDBOX_EXEC}"),
    )
}

/// S1/S2: the profile applies to `/usr/bin/true`, exit 0.
fn applies(id: &'static str, profile: &str) -> CheckResult {
    match sandbox_exec_command(profile, &[TRUE.into()]).output() {
        Ok(output) => verdict(
            id,
            output.status.success(),
            format!(
                "status {}: {}",
                output.status,
                String::from_utf8_lossy(&output.stderr).trim()
            ),
        ),
        Err(error) => failed(id, format!("cannot run {SANDBOX_EXEC}: {error}")),
    }
}

/// A result whose detail is kept only on failure.
fn verdict(id: &'static str, passed: bool, detail: String) -> CheckResult {
    CheckResult {
        id,
        passed,
        detail: (!passed).then_some(detail),
    }
}

fn failed(id: &'static str, detail: String) -> CheckResult {
    verdict(id, false, detail)
}

fn display(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}

/// A private, resolved scratch directory under the temp directory.
struct Scratch {
    root: PathBuf,
}

impl Scratch {
    fn create() -> Result<Scratch, SelfCheckError> {
        let scratch_error = |message: String| SelfCheckError::Scratch { message };
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(|error| scratch_error(error.to_string()))?
            .as_nanos();
        let name = format!("guard-selfcheck.{}.{nanos}", std::process::id());
        let created = std::env::temp_dir().join(name);
        std::fs::DirBuilder::new()
            .mode(0o700)
            .create(&created)
            .map_err(|error| scratch_error(format!("{}: {error}", created.display())))?;
        // Seatbelt matches resolved paths (/private/var/..., not /var/...).
        let root = created
            .canonicalize()
            .map_err(|error| scratch_error(format!("{}: {error}", created.display())))?;
        if root.to_str().is_none() {
            return Err(scratch_error(format!("{} is not UTF-8", root.display())));
        }
        Ok(Scratch { root })
    }

    fn paths(&self) -> Result<SelfCheckPaths, SelfCheckError> {
        let paths = SelfCheckPaths {
            root: self.root.clone(),
            guard: self.root.join("guard-store"),
            workspace: self.root.join("workspace"),
        };
        for directory in [&paths.guard, &paths.workspace] {
            std::fs::create_dir(directory).map_err(|error| SelfCheckError::Scratch {
                message: format!("{}: {error}", directory.display()),
            })?;
        }
        Ok(paths)
    }

    fn remove(self) -> Result<(), SelfCheckError> {
        std::fs::remove_dir_all(&self.root).map_err(|error| SelfCheckError::Scratch {
            message: format!("cannot remove {}: {error}", self.root.display()),
        })
    }
}
