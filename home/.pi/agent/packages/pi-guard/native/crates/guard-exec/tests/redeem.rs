//! `guard-exec --ticket <ticket> --socket <path>` against a scripted daemon,
//! running real commands under real Seatbelt profiles.
//!
//! The daemon is a test double (the scripted `UnixListener` of guard-client's
//! tests, shared by path): the M3 daemon cannot issue tickets before M7, so
//! the success path can only be proven against a double until then, and the
//! real daemon's refusals are covered by the TypeScript process test. What
//! stays real here is everything on guard-exec's side: the client, spec
//! parsing, compilation, the sandbox and the command.

mod common;
#[path = "../../guard-client/tests/common/mod.rs"]
mod fake_daemon;

use common::*;
use fake_daemon::{FakeDaemon, error_frame, failure, receive, response, send_json, welcome};
use guard_client::{ConnectionErrorCode, ResponseErrorCode};
use serde_json::{Value, json};
use std::path::Path;
use std::process::{Command, Output};

const TICKET_DIGITS: usize = 64;
const REDEEM_METHOD: &str = "exec.redeem";
const GUARD_EXEC_CLIENT_NAME: &str = "guard-exec";

fn ticket() -> String {
    "ab".repeat(TICKET_DIGITS / 2)
}

fn redeem_command(socket: &Path) -> Command {
    let mut command = Command::new(GUARD_EXEC);
    command
        .arg("--ticket")
        .arg(ticket())
        .arg("--socket")
        .arg(socket);
    command
}

fn redeem(socket: &Path) -> Output {
    redeem_command(socket).output().expect("run guard-exec")
}

/// A daemon that welcomes the client, reads its request, and answers `reply`.
/// Returns the hello and the request it saw.
fn answering(reply: Value) -> FakeDaemon<(Value, Value)> {
    FakeDaemon::start(move |mut stream| {
        let hello = receive(&mut stream);
        send_json(&mut stream, &welcome());
        let request = receive(&mut stream);
        send_json(&mut stream, &reply);
        (hello, request)
    })
}

#[test]
fn a_redeemed_spec_runs_with_its_cwd_and_env_overlay_and_without_the_connection() {
    assert_not_nested();
    let scratch = Scratch::new("redeem-runs");
    let workspace = scratch.dir("workspace");
    let spec = spec(
        &workspace,
        &[
            SH,
            "-c",
            // fd 3 is the first descriptor the daemon connection would take.
            "pwd -P; echo \"$TMPDIR\"; echo \"$SANDBOX_RUNTIME\"; if test -e /dev/fd/3; then echo inherited-fd; else echo no-extra-fd; fi",
        ],
    );
    let daemon = answering(response(0, wire(&spec)));

    let output = redeem(&daemon.socket);

    assert!(output.status.success(), "{}", stderr(&output));
    assert_eq!(
        stdout(&output),
        format!(
            "{}\n{}\n1\nno-extra-fd\n",
            text(&workspace),
            spec.env.tmpdir
        )
    );
    let (hello, request) = daemon.finish();
    assert_eq!(hello["role"], json!("exec"));
    assert_eq!(hello["client"]["name"], json!(GUARD_EXEC_CLIENT_NAME));
    assert_eq!(hello["client"]["version"], json!(env!("CARGO_PKG_VERSION")));
    assert_eq!(
        request,
        json!({
            "type": "request",
            "requestId": 0,
            "method": REDEEM_METHOD,
            "params": { "ticket": ticket() },
        })
    );
}

#[test]
fn the_commands_status_passes_through_a_redeemed_run() {
    assert_not_nested();
    let scratch = Scratch::new("redeem-status");
    let workspace = scratch.dir("workspace");
    let daemon = answering(response(0, wire(&spec(&workspace, &[SH, "-c", "exit 7"]))));

    let output = redeem(&daemon.socket);

    assert_eq!(output.status.code(), Some(7), "{}", stderr(&output));
    daemon.finish();
}

#[test]
fn every_daemon_refusal_is_reported_by_its_code_and_runs_nothing() {
    for code in ResponseErrorCode::ALL {
        let daemon = answering(failure(0, code.as_str()));
        let output = redeem(&daemon.socket);
        assert_eq!(guard_error_code(&output), code.as_str());
        assert_eq!(stdout(&output), "", "{code:?}");
        daemon.finish();
    }
}

#[test]
fn a_connection_error_frame_is_reported_by_its_code() {
    for code in ConnectionErrorCode::ALL {
        let daemon = FakeDaemon::start(move |mut stream| {
            receive(&mut stream);
            send_json(&mut stream, &error_frame(code.as_str()));
        });
        assert_eq!(guard_error_code(&redeem(&daemon.socket)), code.as_str());
        daemon.finish();
    }
}

#[test]
fn a_spec_the_daemon_sends_that_is_invalid_is_refused_before_anything_runs() {
    let scratch = Scratch::new("redeem-invalid");
    let workspace = scratch.dir("workspace");
    let ran = workspace.join("ran");
    let mut invalid = wire(&spec(
        &workspace,
        &[SH, "-c", "echo x > \"$1\"", "sh", &text(&ran)],
    ));
    invalid["filesystem"]["writeAllowRoots"] = json!([text(&workspace)]);
    invalid["version"] = json!(2);
    let daemon = answering(response(0, invalid));

    let output = redeem(&daemon.socket);

    assert_eq!(guard_error_code(&output), "spec_unsupported_version");
    assert!(!ran.exists(), "the command ran");
    daemon.finish();
}

#[test]
fn a_reply_that_is_not_a_spec_is_refused() {
    let daemon = answering(response(0, json!({ "execTicket": ticket() })));
    assert_eq!(guard_error_code(&redeem(&daemon.socket)), "spec_malformed");
    daemon.finish();
}

#[test]
fn a_missing_socket_is_unreachable() {
    let scratch = Scratch::new("redeem-missing");
    let output = redeem(&scratch.root.join("missing.sock"));
    assert_eq!(guard_error_code(&output), "daemon_unreachable");
}

#[test]
fn a_relative_socket_path_is_refused_before_connecting() {
    let output = redeem(Path::new("relative.sock"));
    assert_eq!(guard_error_code(&output), "socket_path_invalid");
}

#[test]
fn a_daemon_that_never_answers_is_not_waited_for_forever() {
    // The deadline itself is guard-client's, tested there with a short one;
    // here a daemon that closes without a reply must end the run at once.
    let daemon = FakeDaemon::start(|mut stream| {
        receive(&mut stream);
    });
    assert_eq!(guard_error_code(&redeem(&daemon.socket)), "daemon_closed");
    daemon.finish();
}

#[test]
fn a_ticket_needs_exactly_a_socket_beside_it() {
    let ticket = ticket();
    let cases: Vec<Vec<&str>> = vec![
        vec!["--ticket", &ticket],
        vec!["--socket", "/tmp/x.sock"],
        vec!["--ticket", "", "--socket", "/tmp/x.sock"],
        vec!["--ticket", &ticket, "--socket", ""],
        vec!["--ticket", &ticket, "--socket", "/tmp/x.sock", "--extra"],
        vec![
            "--ticket",
            &ticket,
            "--socket",
            "/tmp/x.sock",
            "--self-check",
        ],
    ];
    for arguments in cases {
        let output = Command::new(GUARD_EXEC)
            .args(&arguments)
            .output()
            .expect("run guard-exec");
        assert_eq!(guard_error_code(&output), "usage", "{arguments:?}");
    }
}
