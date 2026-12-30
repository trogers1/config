//! A scripted daemon for the guard-client tests: a real `UnixListener` that
//! accepts one connection and runs a script on it. It is a test double, used
//! because a real daemon cannot be made to send a malformed, oversized, slow
//! or truncated frame, nor to issue the single-use tickets (M7) that the
//! success path needs. The TypeScript process tests drive this client
//! against the real daemon (M3 daemon answers) and against a scripted server
//! built on the daemon's own codec; the schema drift tests check that this
//! crate agrees with the emitted protocol schemas.

#![allow(dead_code)]

use guard_client::{
    ClientError, ClientInfo, ConnectRequest, Connection, MAX_FRAME_BYTES, PROTOCOL_VERSION, Role,
};
use serde_json::{Value, json};
use std::io::{Read, Write};
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::thread::JoinHandle;
use std::time::Duration;

pub const TEST_CLIENT_NAME: &str = "guard-client-test";
pub const TEST_CLIENT_VERSION: &str = "0.0.0";
pub const TIMEOUT: Duration = Duration::from_secs(5);
pub const SHORT_TIMEOUT: Duration = Duration::from_millis(300);
pub const EPOCH: &str = "0123456789abcdef0123456789abcdef";
pub const DAEMON_VERSION: &str = "9.9.9";

static NEXT: AtomicUsize = AtomicUsize::new(0);

/// A listener in a short temp directory (a Unix socket path is limited to
/// 104 bytes on macOS), serving `script` to the first connection.
pub struct FakeDaemon<Outcome> {
    pub socket: PathBuf,
    directory: PathBuf,
    handle: Option<JoinHandle<Outcome>>,
}

impl<Outcome: Send + 'static> FakeDaemon<Outcome> {
    pub fn start(script: impl FnOnce(UnixStream) -> Outcome + Send + 'static) -> Self {
        let directory = std::env::temp_dir().join(format!(
            "gc.{}.{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::SeqCst)
        ));
        std::fs::create_dir(&directory).expect("create the socket directory");
        let socket = directory.join("d.sock");
        let listener = UnixListener::bind(&socket).expect("bind the fake daemon");
        let handle = std::thread::spawn(move || {
            let (stream, _) = listener.accept().expect("accept the client");
            script(stream)
        });
        FakeDaemon {
            socket,
            directory,
            handle: Some(handle),
        }
    }

    /// What the script returned, once it has finished.
    pub fn finish(mut self) -> Outcome {
        self.handle
            .take()
            .expect("finished once")
            .join()
            .expect("the script panicked")
    }
}

impl<Outcome> Drop for FakeDaemon<Outcome> {
    fn drop(&mut self) {
        if let Err(error) = std::fs::remove_dir_all(&self.directory) {
            eprintln!("cannot remove {}: {error}", self.directory.display());
        }
    }
}

pub fn client_info() -> ClientInfo {
    ClientInfo::new(TEST_CLIENT_NAME, TEST_CLIENT_VERSION).expect("valid client info")
}

pub fn connect(socket: &Path, timeout: Duration) -> Result<Connection, ClientError> {
    Connection::connect(ConnectRequest {
        socket,
        role: Role::Exec,
        client: &client_info(),
        timeout,
    })
}

/// Write one frame: a big-endian u32 length, then `body`.
pub fn send(stream: &mut UnixStream, body: &[u8]) {
    let mut frame = (body.len() as u32).to_be_bytes().to_vec();
    frame.extend_from_slice(body);
    stream.write_all(&frame).expect("send a frame");
}

pub fn send_json(stream: &mut UnixStream, value: &Value) {
    send(stream, value.to_string().as_bytes());
}

/// Read one frame body, or `None` when the client closed before sending one.
pub fn receive_bytes(stream: &mut UnixStream) -> Option<Vec<u8>> {
    let mut header = [0u8; 4];
    stream.read_exact(&mut header).ok()?;
    let mut body = vec![0u8; u32::from_be_bytes(header) as usize];
    stream.read_exact(&mut body).ok()?;
    Some(body)
}

pub fn receive(stream: &mut UnixStream) -> Value {
    let body = receive_bytes(stream).expect("the client sent a frame");
    serde_json::from_slice(&body).expect("the client sent JSON")
}

pub fn welcome() -> Value {
    json!({
        "type": "welcome",
        "protocol": PROTOCOL_VERSION,
        "epoch": EPOCH,
        "daemon": { "version": DAEMON_VERSION, "mode": "dev" },
    })
}

/// The `response` to request `request_id` that succeeds with `result`.
pub fn response(request_id: u64, result: Value) -> Value {
    json!({ "type": "response", "requestId": request_id, "ok": true, "result": result })
}

/// The failed `response` to request `request_id`.
pub fn failure(request_id: u64, code: &str) -> Value {
    json!({
        "type": "response",
        "requestId": request_id,
        "ok": false,
        "error": { "code": code, "message": "scripted" },
    })
}

pub fn error_frame(code: &str) -> Value {
    json!({ "type": "error", "error": { "code": code, "message": "scripted" } })
}

/// Read the hello and answer with a welcome, returning the hello.
pub fn accept_hello(stream: &mut UnixStream) -> Value {
    let hello = receive(stream);
    send_json(stream, &welcome());
    hello
}

/// A response body of exactly `MAX_FRAME_BYTES`, to request 0.
pub fn largest_response_body() -> Vec<u8> {
    let frame = |padding: usize| {
        response(0, Value::String("x".repeat(padding)))
            .to_string()
            .into_bytes()
    };
    let empty = frame(0).len();
    let body = frame(MAX_FRAME_BYTES - empty);
    assert_eq!(body.len(), MAX_FRAME_BYTES);
    body
}
