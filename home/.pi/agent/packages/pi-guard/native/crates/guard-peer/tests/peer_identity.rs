//! Behavioral tests through the crate's public API against the real kernel:
//! real sockets, real child processes, no substitutes.
//!
//! Paths only a race reaches have no deterministic test: `ProcessReplaced`
//! from a record that changes between two reads (process_info, the ancestry
//! re-read), `AncestorVanished` (an ancestor exits mid-walk),
//! `AncestorReplaced` (an ancestor's pid is reused mid-walk), `UnexpectedRoot`
//! (a process reparented to pid 0 mid-walk), `PeerReplaced` (the socket's last
//! user changes, or execs, between the two token reads).
//!
//! `InconsistentPeer` (the last user's effective ids differ from the
//! connect-time credential) is privilege-only, not race-only: reaching it
//! needs a peer that changes its effective uid or gid, which an unprivileged
//! test cannot arrange.
//!
//! `ProcessReplaced` for an identity whose pid names another process is
//! tested, as it needs no race.

use std::io::{BufRead, BufReader, Write};
use std::os::fd::{AsFd, OwnedFd};
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::thread;

use guard_peer::{
    LAUNCHD_PID, LOCAL_PEERTOKEN_OPTION, PeerError, ProcessIdentity, StartTime, ancestry, code,
    peer_identity, process_identity, process_info,
};

const NETCAT: &str = "/usr/bin/nc";
const WAITING_COMMAND: &str = "/bin/cat";
const SHELL: &str = "/bin/sh";
const ECHO: &str = "/bin/echo";

fn own_pid() -> i32 {
    i32::try_from(std::process::id()).expect("pid fits pid_t")
}

fn child_pid(child: &Child) -> i32 {
    i32::try_from(child.id()).expect("pid fits pid_t")
}

/// A fresh directory under the temp dir, removed on drop. Kept short so the
/// socket path stays under `sun_path`'s 104 bytes.
struct TempDir(PathBuf);

impl TempDir {
    fn new() -> Self {
        static NEXT: AtomicUsize = AtomicUsize::new(0);
        let path = std::env::temp_dir().join(format!(
            "gp-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        std::fs::create_dir(&path).expect("create temp dir");
        Self(path)
    }

    fn socket(&self) -> PathBuf {
        self.0.join("s.sock")
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        std::fs::remove_dir_all(&self.0).expect("remove temp dir");
    }
}

/// The identity of a child process read while it ran; the child has since
/// exited and been reaped, so its pid names no process (barring reuse).
fn exited_child_identity() -> ProcessIdentity {
    // `cat` runs until its stdin closes, so it is alive while we read it.
    let mut child = Command::new(WAITING_COMMAND)
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .spawn()
        .expect("spawn child");
    let identity = process_identity(child_pid(&child));
    drop(child.stdin.take());
    child.wait().expect("reap child");
    identity.expect("identity of running child")
}

fn spawn_connecting_child(socket: &Path) -> Child {
    Command::new(NETCAT)
        .arg("-U")
        .arg(socket)
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .spawn()
        .expect("spawn nc")
}

fn own_executable() -> PathBuf {
    std::env::current_exe()
        .and_then(|path| path.canonicalize())
        .expect("current exe")
}

#[test]
fn socketpair_peer_is_this_process() {
    let (local, _remote) = UnixStream::pair().expect("socketpair");

    let peer = peer_identity(local.as_fd()).expect("peer identity");

    // SAFETY: these id getters cannot fail.
    let (euid, egid) = unsafe { (libc::geteuid(), libc::getegid()) };
    let credentials = peer.credentials;
    assert_eq!(credentials.pid, own_pid());
    assert_eq!(credentials.uid, euid);
    assert_eq!(credentials.gid, egid);
    assert_eq!(credentials.audit_token_fields.pid, own_pid());
    assert_eq!(credentials.audit_token_fields.euid, euid);
    assert_eq!(credentials.audit_token_fields.egid, egid);
    assert_eq!(
        peer.identity,
        process_identity(own_pid()).expect("own identity")
    );
    assert_eq!(peer.executable_path, own_executable());
}

#[test]
fn listener_sees_in_process_client() {
    let directory = TempDir::new();
    let listener = UnixListener::bind(directory.socket()).expect("bind");
    let path = directory.socket();
    let client = thread::spawn(move || UnixStream::connect(path).expect("connect"));

    let (accepted, _) = listener.accept().expect("accept");
    let peer = peer_identity(accepted.as_fd()).expect("peer identity");
    drop(client.join().expect("client thread"));

    assert_eq!(peer.credentials.pid, own_pid());
    // SAFETY: geteuid cannot fail.
    assert_eq!(peer.credentials.uid, unsafe { libc::geteuid() });
    assert_eq!(
        peer.identity,
        process_identity(own_pid()).expect("own identity")
    );
}

#[test]
fn listener_sees_child_process_and_its_ancestry_reaches_this_process() {
    let directory = TempDir::new();
    let listener = UnixListener::bind(directory.socket()).expect("bind");
    let mut child = spawn_connecting_child(&directory.socket());

    let (accepted, _) = listener.accept().expect("accept");
    let peer = peer_identity(accepted.as_fd()).expect("peer identity");
    let chain = ancestry(peer.identity).expect("child ancestry");
    let child_identity = process_identity(child_pid(&child)).expect("child identity");
    let own_identity = process_identity(own_pid()).expect("own identity");

    // nc keeps the connection open after its stdin closes, so stop it.
    child.kill().expect("stop child");
    child.wait().expect("reap child");

    assert_eq!(peer.credentials.pid, child_pid(&child));
    assert_eq!(peer.credentials.audit_token_fields.pid, child_pid(&child));
    assert_eq!(peer.identity, child_identity);
    assert_eq!(
        peer.executable_path,
        Path::new(NETCAT).canonicalize().expect("nc path")
    );
    assert_eq!(chain.first(), Some(&child_identity));
    assert!(
        chain.contains(&own_identity),
        "{chain:?} lacks {own_identity:?}"
    );
    assert_eq!(chain.last().map(|identity| identity.pid), Some(LAUNCHD_PID));
}

#[test]
fn the_peer_is_the_last_process_to_use_the_socket_not_its_creator() {
    let (local, remote) = UnixStream::pair().expect("socketpair");
    let remote = OwnedFd::from(remote);
    // The shell writes to its end of the pair, then waits on stdin.
    let mut child = Command::new(SHELL)
        .args(["-c", "echo ready; read line"])
        .stdin(Stdio::piped())
        .stdout(remote.try_clone().expect("clone fd"))
        .spawn()
        .expect("spawn shell");
    let mut line = String::new();
    BufReader::new(&local)
        .read_line(&mut line)
        .expect("read from child");

    let peer = peer_identity(local.as_fd());
    let child_identity = process_identity(child_pid(&child));
    drop(child.stdin.take());
    child.wait().expect("reap child");

    let peer = peer.expect("peer identity");
    assert_eq!(peer.credentials.pid, child_pid(&child));
    assert_eq!(peer.identity, child_identity.expect("child identity"));
    drop(remote);
}

/// Writes a line, waits for one on stdin, then execs a new shell that does the
/// same: one process, two images.
const EXEC_BETWEEN_LINES: &str = "echo a; read x; exec /bin/sh -c 'echo b; read y'";

#[test]
fn an_exec_keeps_the_identity_but_changes_the_audit_token() {
    let (local, remote) = UnixStream::pair().expect("socketpair");
    let remote = OwnedFd::from(remote);
    let mut child = Command::new(SHELL)
        .args(["-c", EXEC_BETWEEN_LINES])
        .stdin(Stdio::piped())
        .stdout(remote.try_clone().expect("clone fd"))
        .spawn()
        .expect("spawn shell");
    let mut lines = BufReader::new(&local);
    let mut line = String::new();
    lines.read_line(&mut line).expect("first line");

    let before = peer_identity(local.as_fd());
    let unchanged = peer_identity(local.as_fd());
    let mut stdin = child.stdin.take().expect("child stdin");
    stdin.write_all(b"\n").expect("release the exec");
    line.clear();
    lines.read_line(&mut line).expect("second line");
    let after = peer_identity(local.as_fd());
    drop(stdin);
    child.wait().expect("reap child");

    let before = before.expect("identity before the exec");
    let unchanged = unchanged.expect("identity read again");
    let after = after.expect("identity after the exec");
    assert_eq!(
        unchanged.credentials.audit_token,
        before.credentials.audit_token
    );
    assert_eq!(after.identity, before.identity);
    assert_ne!(
        after.credentials.audit_token_fields.pidversion,
        before.credentials.audit_token_fields.pidversion
    );
    assert_ne!(
        after.credentials.audit_token,
        before.credentials.audit_token
    );
    drop(remote);
}

#[test]
fn a_peer_whose_last_user_exited_fails_the_token_read() {
    let (local, remote) = UnixStream::pair().expect("socketpair");
    let remote = OwnedFd::from(remote);
    // echo writes to this process's open end of the pair, then exits, so the
    // pair stays connected while its last user is gone.
    let status = Command::new(ECHO)
        .arg("written")
        .stdout(remote.try_clone().expect("clone fd"))
        .status()
        .expect("run echo");
    assert!(status.success());

    let error = peer_identity(local.as_fd()).expect_err("token of an exited process");

    match &error {
        PeerError::SocketOption { option, source, .. } => {
            assert_eq!(*option, LOCAL_PEERTOKEN_OPTION);
            assert_eq!(source.raw_os_error(), Some(libc::EINVAL));
        }
        other => panic!("unexpected error {other}"),
    }
    assert_eq!(error.code(), code::SOCKET_OPTION_FAILED);
    drop(remote);
}

#[test]
fn ancestry_of_this_process_starts_here_and_ends_at_launchd_in_start_order() {
    let own = process_identity(own_pid()).expect("own identity");
    let chain = ancestry(own).expect("own ancestry");

    assert_eq!(chain.first(), Some(&own));
    // SAFETY: getppid cannot fail.
    assert_eq!(
        chain.get(1).map(|identity| identity.pid),
        Some(unsafe { libc::getppid() })
    );
    assert_eq!(chain.last().map(|identity| identity.pid), Some(LAUNCHD_PID));
    assert!(
        chain
            .windows(2)
            .all(|pair| pair[1].start_time < pair[0].start_time),
        "every ancestor starts before its child: {chain:?}"
    );
}

#[test]
fn process_info_describes_this_process() {
    let info = process_info(own_pid()).expect("own process info");

    // SAFETY: geteuid and getppid cannot fail.
    let (euid, ppid) = unsafe { (libc::geteuid(), libc::getppid()) };
    assert_eq!(info.pid, own_pid());
    assert_eq!(info.ppid, ppid);
    assert_eq!(info.uid, euid);
    assert_eq!(
        info.identity(),
        process_identity(own_pid()).expect("own identity")
    );
    assert_eq!(info.executable_path, own_executable());
}

#[test]
fn a_pid_with_no_process_is_reported_as_not_found() {
    let exited = exited_child_identity();

    assert!(matches!(
        process_info(exited.pid),
        Err(PeerError::ProcessNotFound { pid }) if pid == exited.pid
    ));
    assert!(matches!(
        process_identity(exited.pid),
        Err(PeerError::ProcessNotFound { pid }) if pid == exited.pid
    ));
    assert!(matches!(
        ancestry(exited),
        Err(PeerError::ProcessNotFound { pid }) if pid == exited.pid
    ));
}

#[test]
fn ancestry_refuses_an_identity_its_pid_no_longer_names() {
    let own = process_identity(own_pid()).expect("own identity");
    let earlier = StartTime {
        seconds: own.start_time.seconds - 1,
        ..own.start_time
    };
    let later = StartTime {
        seconds: own.start_time.seconds + 1,
        ..own.start_time
    };

    for start_time in [earlier, later] {
        let stale = ProcessIdentity {
            pid: own.pid,
            start_time,
        };
        assert!(
            matches!(
                ancestry(stale),
                Err(PeerError::ProcessReplaced { pid }) if pid == own.pid
            ),
            "{stale:?}"
        );
    }
}

/// Reaps the child when dropped, so a failed assertion leaves no zombie.
struct ReapOnDrop(Child);

impl Drop for ReapOnDrop {
    fn drop(&mut self) {
        self.0.wait().expect("reap child");
    }
}

#[test]
fn an_exited_unreaped_child_is_reported_as_not_found() {
    // `cat` runs until its stdin closes.
    let mut child = Command::new(WAITING_COMMAND)
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .spawn()
        .expect("spawn child");
    let pid = child_pid(&child);
    let identity = process_identity(pid);
    drop(child.stdin.take());
    let zombie = ReapOnDrop(child);
    let identity = identity.expect("identity of running child");
    // Wait for the exit without reaping, so the pid stays a zombie.
    // SAFETY: `info` is a zeroed siginfo_t the kernel fills in.
    let mut info: libc::siginfo_t = unsafe { std::mem::zeroed() };
    let id = libc::id_t::try_from(pid).expect("positive pid");
    // SAFETY: `info` is a live, writable siginfo_t.
    let waited = unsafe { libc::waitid(libc::P_PID, id, &mut info, libc::WEXITED | libc::WNOWAIT) };
    assert_eq!(waited, 0, "{}", std::io::Error::last_os_error());

    // SAFETY: signal 0 only checks that the pid names a process.
    assert_eq!(unsafe { libc::kill(pid, 0) }, 0, "the zombie still exists");
    assert!(matches!(
        process_identity(pid),
        Err(PeerError::ProcessNotFound { pid: reported }) if reported == pid
    ));
    assert!(matches!(
        process_info(pid),
        Err(PeerError::ProcessNotFound { pid: reported }) if reported == pid
    ));
    assert!(matches!(
        ancestry(identity),
        Err(PeerError::ProcessNotFound { pid: reported }) if reported == pid
    ));
    drop(zombie);
}

#[test]
fn non_positive_pids_are_rejected_before_any_lookup() {
    for pid in [0, -1] {
        assert!(matches!(
            process_info(pid),
            Err(PeerError::InvalidPid { pid: rejected }) if rejected == pid
        ));
        let identity = ProcessIdentity {
            pid,
            start_time: StartTime {
                seconds: 0,
                microseconds: 0,
            },
        };
        assert!(matches!(
            ancestry(identity),
            Err(PeerError::InvalidPid { pid: rejected }) if rejected == pid
        ));
    }
}

#[test]
fn start_time_distinguishes_processes_so_a_reused_pid_never_matches() {
    let own = process_identity(own_pid()).expect("own identity");
    let first = exited_child_identity();
    let second = exited_child_identity();

    assert!(own.start_time < first.start_time);
    assert!(first.start_time < second.start_time);
    // Reading the same live process twice gives the same identity.
    assert_eq!(
        process_identity(own_pid()).expect("own identity again"),
        own
    );
    // An exited process's identity no longer resolves: its pid now names no
    // process, or (if reused) one with a later start time.
    match process_identity(first.pid) {
        Err(PeerError::ProcessNotFound { pid }) => assert_eq!(pid, first.pid),
        Ok(current) => assert!(current.start_time > first.start_time),
        Err(other) => panic!("unexpected error {other}"),
    }
}
