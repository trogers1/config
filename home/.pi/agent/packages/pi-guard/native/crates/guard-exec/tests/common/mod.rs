//! Shared fixtures for the guard-exec behavior tests. These run real
//! `sandbox-exec`, so they must run outside any other Seatbelt sandbox (it
//! does not nest); `assert_not_nested` fails loudly instead of letting every
//! test fail with a confusing EPERM.

#![allow(dead_code)]

use guard_exec::{EXIT_GUARD_FAILURE, SANDBOX_EXEC};
use guard_sbpl::{
    EXEC_SPEC_VERSION, ExecEnvironment, ExecSpec, FilesystemSpec, NetworkMode, NetworkSpec,
    SandboxRuntimeMarker,
};
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use std::process::{Command, Output};
use std::sync::atomic::{AtomicUsize, Ordering};

pub const GUARD_EXEC: &str = env!("CARGO_BIN_EXE_guard-exec");
pub const SH: &str = "/bin/sh";
pub const BASH: &str = "/bin/bash";
pub const EPERM_MESSAGE: &str = "Operation not permitted";

/// A resolved scratch directory, removed on drop.
pub struct Scratch {
    pub root: PathBuf,
}

static NEXT_SCRATCH: AtomicUsize = AtomicUsize::new(0);

impl Scratch {
    pub fn new(label: &str) -> Scratch {
        let name = format!(
            "guard-exec-test.{}.{}.{label}",
            std::process::id(),
            NEXT_SCRATCH.fetch_add(1, Ordering::SeqCst)
        );
        let created = std::env::temp_dir().join(name);
        std::fs::create_dir(&created).expect("create scratch directory");
        // Seatbelt matches resolved paths.
        let root = created.canonicalize().expect("resolve scratch directory");
        Scratch { root }
    }

    pub fn dir(&self, name: &str) -> PathBuf {
        let directory = self.root.join(name);
        std::fs::create_dir_all(&directory).expect("create fixture directory");
        directory
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        // A failed cleanup must not mask the test's own result.
        if let Err(error) = std::fs::remove_dir_all(&self.root) {
            eprintln!("cannot remove {}: {error}", self.root.display());
        }
    }
}

pub fn text(path: &Path) -> String {
    path.to_str().expect("UTF-8 test path").to_owned()
}

/// A spec with network denied and nothing allowed beyond what is given.
pub fn spec(cwd: &Path, argv: &[&str]) -> ExecSpec {
    ExecSpec {
        version: EXEC_SPEC_VERSION,
        argv: argv.iter().map(|argument| argument.to_string()).collect(),
        cwd: text(cwd),
        session_root: text(cwd),
        home: text(cwd),
        log_tag: "guard-exec-test".into(),
        env: ExecEnvironment {
            tmpdir: text(cwd),
            sandbox_runtime: SandboxRuntimeMarker::On,
            java_tool_options: None,
        },
        filesystem: FilesystemSpec {
            read_allow_roots: Vec::new(),
            read_deny_roots: Vec::new(),
            write_allow_roots: Vec::new(),
            write_deny_roots: Vec::new(),
        },
        network: NetworkSpec {
            mode: NetworkMode::Deny,
            allow_local_binding: false,
        },
        allow_apple_events: false,
        allow_mach_lookup: Vec::new(),
    }
}

/// The wire JSON for `spec`.
pub fn wire(spec: &ExecSpec) -> Value {
    serde_json::to_value(spec).expect("an ExecSpec serializes")
}

/// `guard-exec --spec-file` for `value`, not yet started.
pub fn guard_exec_command(scratch: &Scratch, value: &Value) -> Command {
    let path = scratch.root.join(format!(
        "spec-{}.json",
        NEXT_SCRATCH.fetch_add(1, Ordering::SeqCst)
    ));
    std::fs::write(&path, value.to_string()).expect("write spec file");
    let mut command = Command::new(GUARD_EXEC);
    command.arg("--spec-file").arg(path);
    command
}

pub fn run_spec(scratch: &Scratch, spec: &ExecSpec) -> Output {
    guard_exec_command(scratch, &wire(spec))
        .output()
        .expect("run guard-exec")
}

pub fn stderr(output: &Output) -> String {
    String::from_utf8_lossy(&output.stderr).into_owned()
}

pub fn stdout(output: &Output) -> String {
    String::from_utf8_lossy(&output.stdout).into_owned()
}

/// The JSON error guard-exec prints on stderr before any command runs.
pub fn guard_error_code(output: &Output) -> String {
    assert_eq!(
        output.status.code(),
        Some(EXIT_GUARD_FAILURE),
        "{}",
        stderr(output)
    );
    let error: Value = serde_json::from_str(stderr(output).trim()).expect("JSON error");
    assert_eq!(error["ok"], json!(false));
    error["error"]["code"]
        .as_str()
        .expect("error code")
        .to_owned()
}

pub fn assert_not_nested() {
    let probe = Command::new(SANDBOX_EXEC)
        .args(["-p", "(version 1)(allow default)", "/usr/bin/true"])
        .output()
        .expect("run sandbox-exec");
    assert!(
        probe.status.success(),
        "guard-exec tests apply real Seatbelt profiles and must run outside any other sandbox: {}",
        stderr(&probe)
    );
}
