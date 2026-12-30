//! `guard-exec` running real commands under real Seatbelt profiles, through
//! the binary (`--spec-file`, the test-only entry point). Run outside any
//! agent sandbox: Seatbelt does not nest.

mod common;

use common::*;
use guard_sbpl::{ExecSpec, JAVA_PREFER_IPV4_STACK, NetworkMode};
use serde_json::json;
use std::io::{BufRead, BufReader, Write};
use std::net::{TcpListener, TcpStream};
use std::os::unix::process::ExitStatusExt;
use std::process::Stdio;

#[test]
fn writes_succeed_inside_write_allow_roots_and_fail_with_eperm_outside() {
    assert_not_nested();
    let scratch = Scratch::new("write-allow");
    let allowed = scratch.dir("allowed");
    let outside = scratch.dir("outside");
    let inside_file = allowed.join("written");
    let outside_file = outside.join("written");
    let mut spec = spec(
        &allowed,
        &[SH, "-c", "echo x > \"$1\"; echo x > \"$2\"", "sh"],
    );
    spec.argv.extend([text(&inside_file), text(&outside_file)]);
    spec.filesystem.write_allow_roots = vec![text(&allowed)];

    let output = run_spec(&scratch, &spec);

    assert!(inside_file.exists(), "{}", stderr(&output));
    assert!(!outside_file.exists());
    assert!(!output.status.success());
    assert!(
        stderr(&output).contains(&format!("{}: {EPERM_MESSAGE}", text(&outside_file))),
        "{}",
        stderr(&output)
    );
}

#[test]
fn default_write_paths_are_under_the_specs_home_not_this_processs() {
    assert_not_nested();
    let scratch = Scratch::new("spec-home");
    let workspace = scratch.dir("workspace");
    let spec_home = scratch.dir("spec-home");
    let process_home = scratch.dir("process-home");
    let logs = ".npm/_logs";
    scratch.dir(&format!("spec-home/{logs}"));
    scratch.dir(&format!("process-home/{logs}"));
    let under_spec_home = spec_home.join(logs).join("written");
    let under_process_home = process_home.join(logs).join("written");
    let mut spec = spec(
        &workspace,
        &[SH, "-c", "echo x > \"$1\"; echo x > \"$2\"", "sh"],
    );
    spec.argv
        .extend([text(&under_spec_home), text(&under_process_home)]);
    spec.home = text(&spec_home);

    let output = guard_exec_command(&scratch, &wire(&spec))
        .env("HOME", &process_home)
        .output()
        .expect("run guard-exec");

    assert!(under_spec_home.exists(), "{}", stderr(&output));
    assert!(!under_process_home.exists());
    assert!(
        stderr(&output).contains(&format!("{}: {EPERM_MESSAGE}", text(&under_process_home))),
        "{}",
        stderr(&output)
    );
}

#[test]
fn write_deny_roots_inside_write_allow_roots_are_denied() {
    assert_not_nested();
    let scratch = Scratch::new("write-deny");
    let allowed = scratch.dir("allowed");
    let protected = scratch.dir("allowed/protected");
    let denied_file = protected.join("written");
    let renamed = allowed.join("to-move");
    std::fs::write(&renamed, "x").expect("seed file to move");
    let mut spec = spec(
        &allowed,
        &[SH, "-c", "echo x > \"$1\"; /bin/mv \"$2\" \"$3\"", "sh"],
    );
    spec.argv.extend([
        text(&denied_file),
        text(&renamed),
        text(&protected.join("moved")),
    ]);
    spec.filesystem.write_allow_roots = vec![text(&allowed)];
    spec.filesystem.write_deny_roots = vec![text(&protected)];

    let output = run_spec(&scratch, &spec);

    assert!(!denied_file.exists());
    assert!(!protected.join("moved").exists());
    assert!(renamed.exists());
    assert!(
        stderr(&output).contains(EPERM_MESSAGE),
        "{}",
        stderr(&output)
    );
}

#[test]
fn mandatory_denies_are_anchored_at_the_session_root_not_the_cwd() {
    assert_not_nested();
    let scratch = Scratch::new("deny-anchor");
    let root = scratch.dir("root");
    let cwd = scratch.dir("root/src");
    let mut spec = spec(
        &cwd,
        &[SH, "-c", "echo x > ../.gitconfig; echo y > allowed"],
    );
    spec.session_root = text(&root);
    spec.filesystem.write_allow_roots = vec![text(&root)];

    let output = run_spec(&scratch, &spec);

    assert!(cwd.join("allowed").exists(), "{}", stderr(&output));
    assert!(!root.join(".gitconfig").exists());
    assert!(
        stderr(&output).contains(EPERM_MESSAGE),
        "{}",
        stderr(&output)
    );
}

#[test]
fn a_missing_session_root_fails_before_anything_runs() {
    let scratch = Scratch::new("missing-root");
    let workspace = scratch.dir("workspace");
    let ran = workspace.join("ran");
    let mut spec = spec(&workspace, &[SH, "-c", "echo x > ran"]);
    spec.session_root = text(&scratch.root.join("missing"));
    spec.filesystem.write_allow_roots = vec![text(&workspace)];

    let output = run_spec(&scratch, &spec);

    assert_eq!(guard_error_code(&output), "session_root_unavailable");
    assert!(!ran.exists());
}

#[test]
fn read_deny_roots_are_unreadable() {
    assert_not_nested();
    let scratch = Scratch::new("read-deny");
    let workspace = scratch.dir("workspace");
    let secrets = scratch.dir("secrets");
    let secret = secrets.join("token");
    let readable = workspace.join("readable");
    std::fs::write(&secret, "do-not-disclose").expect("seed secret");
    std::fs::write(&readable, "visible").expect("seed readable file");
    let mut spec = spec(&workspace, &["/bin/cat"]);
    spec.argv.extend([text(&readable), text(&secret)]);
    spec.filesystem.read_deny_roots = vec![text(&secrets)];

    let output = run_spec(&scratch, &spec);

    assert_eq!(stdout(&output), "visible");
    assert!(!stdout(&output).contains("do-not-disclose"));
    assert!(
        stderr(&output).contains(&format!("{}: {EPERM_MESSAGE}", text(&secret))),
        "{}",
        stderr(&output)
    );
}

/// TEST-NET-1: never routed, so only the sandbox can answer immediately.
const UNROUTED_ADDRESS: &str = "192.0.2.1/9";
const CONNECT: &str = "exec 3<>/dev/tcp/$1 || exit 1; IFS= read -r line <&3; echo \"$line\"";
const GREETING: &str = "connected";

/// A loopback server outside the sandbox that greets one client.
fn greeting_server() -> (String, std::thread::JoinHandle<()>) {
    let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback listener");
    let port = listener.local_addr().expect("listener address").port();
    let server = std::thread::spawn(move || {
        let (mut stream, _) = listener.accept().expect("accept a client");
        stream
            .write_all(format!("{GREETING}\n").as_bytes())
            .expect("greet client");
    });
    (format!("127.0.0.1/{port}"), server)
}

/// Unblock a server still waiting in `accept` because every sandboxed
/// connect was denied: an unsandboxed connect always succeeds.
fn release(address: &str, server: std::thread::JoinHandle<()>) {
    let stream = TcpStream::connect(address.replace('/', ":")).expect("unblock the server");
    server.join().expect("server thread");
    drop(stream);
}

#[test]
fn network_deny_blocks_outbound_and_loopback_connects() {
    assert_not_nested();
    let scratch = Scratch::new("network-deny");
    let workspace = scratch.dir("workspace");
    let (loopback, server) = greeting_server();
    for address in [UNROUTED_ADDRESS, loopback.as_str()] {
        let spec = spec(&workspace, &[BASH, "-c", CONNECT, "bash", address]);

        let output = run_spec(&scratch, &spec);

        assert!(!output.status.success(), "{address}");
        assert!(
            stderr(&output).contains(&format!("connect: {EPERM_MESSAGE}")),
            "{address}: {}",
            stderr(&output)
        );
    }
    release(&loopback, server);
}

/// Turn on local binding, with the `JAVA_TOOL_OPTIONS` a spec must then carry.
fn allow_local_binding(spec: &mut ExecSpec) {
    spec.network.allow_local_binding = true;
    spec.env.java_tool_options = Some(JAVA_PREFER_IPV4_STACK.to_owned());
}

#[test]
fn local_binding_allows_loopback_but_not_outbound() {
    assert_not_nested();
    let scratch = Scratch::new("local-binding");
    let workspace = scratch.dir("workspace");
    let (loopback, server) = greeting_server();
    let mut connect_loopback = spec(&workspace, &[BASH, "-c", CONNECT, "bash", &loopback]);
    allow_local_binding(&mut connect_loopback);
    let output = run_spec(&scratch, &connect_loopback);
    assert_eq!(stdout(&output).trim(), GREETING, "{}", stderr(&output));
    server.join().expect("server thread");

    let mut connect_outbound = connect_loopback.clone();
    connect_outbound.argv[4] = UNROUTED_ADDRESS.into();
    let output = run_spec(&scratch, &connect_outbound);
    assert!(
        stderr(&output).contains(&format!("connect: {EPERM_MESSAGE}")),
        "{}",
        stderr(&output)
    );
}

/// `nc -l` on a free loopback port inside the sandbox, fed by a connect from
/// inside the same sandbox.
const LISTEN_AND_FEED: &str = "/usr/bin/nc -l 127.0.0.1 \"$1\" > \"$2\" & listener=$!
for attempt in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do
  if (echo fed > /dev/tcp/127.0.0.1/\"$1\") 2>/dev/null; then break; fi
  sleep 0.1
done
wait \"$listener\"";

#[test]
fn a_loopback_listener_needs_allow_local_binding() {
    assert_not_nested();
    let scratch = Scratch::new("listener");
    let workspace = scratch.dir("workspace");
    let received = workspace.join("received");
    let port = TcpListener::bind("127.0.0.1:0")
        .and_then(|listener| listener.local_addr())
        .expect("find a free port")
        .port()
        .to_string();
    let mut listen = spec(
        &workspace,
        &[BASH, "-c", LISTEN_AND_FEED, "bash", &port, &text(&received)],
    );
    listen.filesystem.write_allow_roots = vec![text(&workspace)];

    let denied = run_spec(&scratch, &listen);
    assert!(!denied.status.success());
    assert!(
        stderr(&denied).contains(&format!("nc: {EPERM_MESSAGE}")),
        "{}",
        stderr(&denied)
    );

    allow_local_binding(&mut listen);
    let allowed = run_spec(&scratch, &listen);
    assert!(allowed.status.success(), "{}", stderr(&allowed));
    assert_eq!(
        std::fs::read_to_string(&received).expect("listener output"),
        "fed\n"
    );
}

#[test]
fn network_allow_permits_loopback_without_local_binding() {
    assert_not_nested();
    let scratch = Scratch::new("network-allow");
    let workspace = scratch.dir("workspace");
    let (loopback, server) = greeting_server();
    let mut spec = spec(&workspace, &[BASH, "-c", CONNECT, "bash", &loopback]);
    spec.network.mode = NetworkMode::Allow;

    let output = run_spec(&scratch, &spec);

    assert_eq!(stdout(&output).trim(), GREETING, "{}", stderr(&output));
    server.join().expect("server thread");
}

#[test]
fn the_command_exit_status_passes_through() {
    assert_not_nested();
    let scratch = Scratch::new("exit-status");
    let workspace = scratch.dir("workspace");
    for status in [0, 1, 7, 124] {
        let script = format!("exit {status}");
        let output = run_spec(&scratch, &spec(&workspace, &[SH, "-c", &script]));
        assert_eq!(output.status.code(), Some(status));
    }
}

#[test]
fn signals_sent_to_guard_exec_terminate_the_command() {
    assert_not_nested();
    let scratch = Scratch::new("signals");
    let workspace = scratch.dir("workspace");
    for signal in [libc::SIGINT, libc::SIGTERM, libc::SIGHUP] {
        let spec = spec(&workspace, &[SH, "-c", "echo ready; exec /bin/sleep 30"]);
        let mut child = guard_exec_command(&scratch, &wire(&spec))
            .stdout(Stdio::piped())
            .spawn()
            .expect("spawn guard-exec");
        let mut ready = String::new();
        BufReader::new(child.stdout.take().expect("piped stdout"))
            .read_line(&mut ready)
            .expect("read readiness");
        assert_eq!(ready.trim(), "ready");
        let pid = libc::pid_t::try_from(child.id()).expect("pid fits pid_t");
        // SAFETY: `kill` has no memory-safety preconditions; `pid` is our child.
        assert_eq!(unsafe { libc::kill(pid, signal) }, 0);

        let status = child.wait().expect("wait for guard-exec");

        assert_eq!(status.signal(), Some(signal), "{status}");
    }
}

#[test]
fn the_command_starts_with_default_sigpipe() {
    assert_not_nested();
    let scratch = Scratch::new("sigpipe");
    let workspace = scratch.dir("workspace");
    // With SIGPIPE ignored, `yes` would report "Broken pipe" instead of dying.
    let output = run_spec(
        &scratch,
        &spec(&workspace, &[SH, "-c", "/usr/bin/yes | /usr/bin/head -n 1"]),
    );
    assert_eq!(stdout(&output), "y\n");
    assert_eq!(stderr(&output), "");
}

#[test]
fn the_command_runs_in_the_spec_cwd_with_the_inherited_environment() {
    assert_not_nested();
    let scratch = Scratch::new("cwd-env");
    let workspace = scratch.dir("workspace");
    let marker = "guard-exec-inherited";
    let mut spec = spec(
        &workspace,
        &[
            SH,
            "-c",
            "pwd -P; echo \"$GUARD_EXEC_TEST_VALUE\"; echo x > relative",
        ],
    );
    spec.filesystem.write_allow_roots = vec![text(&workspace)];

    let output = guard_exec_command(&scratch, &wire(&spec))
        .env("GUARD_EXEC_TEST_VALUE", marker)
        .current_dir(&scratch.root)
        .output()
        .expect("run guard-exec");

    assert_eq!(stdout(&output), format!("{}\n{marker}\n", text(&workspace)));
    assert!(workspace.join("relative").exists(), "{}", stderr(&output));
}

#[test]
fn the_command_gets_the_overlay_over_its_inherited_environment_and_nothing_else() {
    assert_not_nested();
    let scratch = Scratch::new("env-overlay");
    let workspace = scratch.dir("workspace");
    let mut spec = spec(&workspace, &["/usr/bin/env"]);
    spec.network.allow_local_binding = true;
    // The core appends the flag to the session's own value; guard-exec sets
    // the spec's value over whatever it inherits.
    spec.env.java_tool_options = Some(format!("-Xmx1g {JAVA_PREFER_IPV4_STACK}"));
    let inherited = "GUARD_EXEC_TEST_VALUE=inherited";

    let output = guard_exec_command(&scratch, &wire(&spec))
        .env_clear()
        .env("GUARD_EXEC_TEST_VALUE", "inherited")
        .env("TMPDIR", "/replaced")
        .env("JAVA_TOOL_OPTIONS", "-Xss2m")
        .output()
        .expect("run guard-exec");

    assert!(output.status.success(), "{}", stderr(&output));
    let mut seen: Vec<String> = stdout(&output).lines().map(str::to_owned).collect();
    seen.sort();
    let mut expected: Vec<String> = spec
        .env
        .variables()
        .into_iter()
        .map(|(name, value)| format!("{name}={value}"))
        .chain([inherited.to_owned()])
        .collect();
    expected.sort();
    assert_eq!(seen, expected);
}

#[test]
fn invalid_specs_fail_before_anything_runs() {
    let scratch = Scratch::new("invalid");
    let workspace = scratch.dir("workspace");
    let ran = workspace.join("ran");
    let mut valid = wire(&spec(&workspace, &[SH, "-c", "echo x > \"$1\"", "sh"]));
    valid["argv"]
        .as_array_mut()
        .expect("argv")
        .push(json!(text(&ran)));
    valid["filesystem"]["writeAllowRoots"] = json!([text(&workspace)]);

    let mut cases = Vec::new();
    let mut version = valid.clone();
    version["version"] = json!(2);
    cases.push((version, "spec_unsupported_version"));
    let mut relative = valid.clone();
    relative["filesystem"]["writeDenyRoots"] = json!(["relative"]);
    cases.push((relative, "spec_relative_path"));
    let mut unknown = valid.clone();
    unknown["proxy"] = json!({});
    cases.push((unknown, "spec_malformed"));
    let mut missing_cwd = valid.clone();
    missing_cwd["cwd"] = json!(text(&workspace.join("missing")));
    cases.push((missing_cwd, "cwd_unavailable"));

    for (value, code) in cases {
        let output = guard_exec_command(&scratch, &value)
            .output()
            .expect("run guard-exec");
        assert_eq!(guard_error_code(&output), code);
        assert!(!ran.exists(), "{code}: the command ran");
    }
}

#[test]
fn unknown_arguments_fail() {
    for (arguments, code) in [
        (vec![], "usage"),
        (vec!["--self-check", "--extra"], "usage"),
    ] {
        let output = std::process::Command::new(GUARD_EXEC)
            .args(&arguments)
            .output()
            .expect("run guard-exec");
        assert_eq!(guard_error_code(&output), code, "{arguments:?}");
    }
}
