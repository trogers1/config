//! One connection to a daemon socket: connect, `hello`/`welcome`, then one
//! request at a time with its `requestId` checked on the way back.

use crate::error::ClientError;
use crate::frame::{Deadline, read_frame, write_frame};
use crate::message::{
    DaemonInfo, EPOCH_HEX_DIGITS, ErrorFrame, FrameKind, HelloFrame, HelloType,
    MAX_SOFTWARE_FIELD_LENGTH, PROTOCOL_VERSION, ProtocolProbe, RequestFrame, RequestType,
    ResponseFrame, Role, Software, WelcomeFrame,
};
use serde::Serialize;
use serde::de::DeserializeOwned;
use serde_json::value::RawValue;
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::sync::mpsc;
use std::time::Duration;

const CONNECTING: &str = "connecting";
const HANDSHAKE: &str = "the handshake";
const REQUEST: &str = "the request";

/// Who is calling, as the daemon records it: a non-empty name and version of
/// at most [`MAX_SOFTWARE_FIELD_LENGTH`] characters each (`handshake.json`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ClientInfo {
    name: String,
    version: String,
}

impl ClientInfo {
    pub fn new(name: &str, version: &str) -> Result<ClientInfo, ClientError> {
        for (field, value) in [("name", name), ("version", version)] {
            let length = value.chars().count();
            if length == 0 || length > MAX_SOFTWARE_FIELD_LENGTH {
                return Err(ClientError::ClientInfoInvalid {
                    message: format!(
                        "{field} must be 1 to {MAX_SOFTWARE_FIELD_LENGTH} characters, not {length}"
                    ),
                });
            }
        }
        Ok(ClientInfo {
            name: name.to_owned(),
            version: version.to_owned(),
        })
    }
}

/// What [`Connection::connect`] needs.
pub struct ConnectRequest<'a> {
    pub socket: &'a Path,
    pub role: Role,
    pub client: &'a ClientInfo,
    /// The deadline for connecting and the handshake together, and then for
    /// each request with its reply.
    pub timeout: Duration,
}

/// A connected, handshaken daemon connection. After any error the connection
/// is finished: the daemon closes it after an `error` frame, and a client
/// that saw an invalid frame must not trust what follows.
#[derive(Debug)]
pub struct Connection {
    stream: UnixStream,
    timeout: Duration,
    epoch: String,
    daemon: DaemonInfo,
    next_request_id: u64,
}

impl Connection {
    pub fn connect(request: ConnectRequest<'_>) -> Result<Connection, ClientError> {
        let deadline = Deadline::after(request.timeout, CONNECTING);
        let mut stream = connect_stream(request.socket, &deadline)?;
        let deadline = deadline.during(HANDSHAKE);
        let hello = HelloFrame {
            kind: HelloType::Only,
            protocol: PROTOCOL_VERSION,
            role: request.role,
            client: Software {
                name: &request.client.name,
                version: &request.client.version,
            },
        };
        write_frame(&mut stream, &encode(&hello)?, &deadline)?;
        let body = read_frame(&mut stream, &deadline)?;
        let welcome = match frame_kind(&body)?.as_str() {
            "welcome" => {
                // A welcome of another major version may have other fields,
                // so the version is read before the strict shape is.
                let found = decode::<ProtocolProbe>(&body)?.protocol;
                if found != PROTOCOL_VERSION {
                    return Err(ClientError::ProtocolMismatch { found });
                }
                decode::<WelcomeFrame>(&body)?
            }
            "error" => return Err(rejected(&body)?),
            other => return Err(unexpected_kind(other, "a welcome")),
        };
        check_epoch(&welcome.epoch)?;
        Ok(Connection {
            stream,
            timeout: request.timeout,
            epoch: welcome.epoch,
            daemon: welcome.daemon,
            next_request_id: 0,
        })
    }

    /// The daemon's per-start random epoch from its `welcome`.
    pub fn epoch(&self) -> &str {
        &self.epoch
    }

    pub fn daemon(&self) -> &DaemonInfo {
        &self.daemon
    }

    /// Send `method` and return the `result` of its successful response, as
    /// the daemon wrote it (the caller validates it). A failed response is
    /// [`ClientError::Refused`], and its code must be one the `exec` role's
    /// only method, `exec.redeem`, can fail with (`response.json`).
    pub fn request<Params: Serialize>(
        &mut self,
        method: &str,
        params: &Params,
    ) -> Result<Box<RawValue>, ClientError> {
        let deadline = Deadline::after(self.timeout, REQUEST);
        let request_id = self.next_request_id;
        self.next_request_id += 1;
        let frame = RequestFrame {
            kind: RequestType::Only,
            request_id,
            method,
            params,
        };
        write_frame(&mut self.stream, &encode(&frame)?, &deadline)?;
        let body = read_frame(&mut self.stream, &deadline)?;
        match frame_kind(&body)?.as_str() {
            "response" => response_result(&body, request_id),
            "error" => Err(rejected(&body)?),
            other => Err(unexpected_kind(other, "a response")),
        }
    }
}

/// `UnixStream::connect` has no timeout, and a daemon whose accept backlog is
/// full could block it, so it runs on its own thread that the deadline
/// abandons. The abandoned thread ends when the connect call returns.
fn connect_stream(socket: &Path, deadline: &Deadline) -> Result<UnixStream, ClientError> {
    let (sender, receiver) = mpsc::channel();
    let path: PathBuf = socket.to_owned();
    std::thread::spawn(move || {
        // The receiver is gone only after the deadline, when nobody wants it.
        let _ = sender.send(UnixStream::connect(&path));
    });
    match receiver.recv_timeout(deadline.remaining()?) {
        Ok(Ok(stream)) => Ok(stream),
        Ok(Err(error)) => Err(ClientError::Unreachable {
            socket: socket.to_owned(),
            message: error.to_string(),
        }),
        Err(mpsc::RecvTimeoutError::Timeout) => Err(ClientError::Timeout {
            during: deadline.during,
        }),
        Err(mpsc::RecvTimeoutError::Disconnected) => Err(ClientError::Io {
            during: deadline.during,
            message: "the connect thread ended without a result".to_owned(),
        }),
    }
}

fn encode<Frame: Serialize>(frame: &Frame) -> Result<Vec<u8>, ClientError> {
    serde_json::to_vec(frame).map_err(|error| ClientError::ReplyInvalid {
        message: format!("cannot encode a frame: {error}"),
    })
}

fn decode<Frame: DeserializeOwned>(body: &[u8]) -> Result<Frame, ClientError> {
    serde_json::from_slice(body).map_err(|error| ClientError::ReplyInvalid {
        message: error.to_string(),
    })
}

fn frame_kind(body: &[u8]) -> Result<String, ClientError> {
    Ok(decode::<FrameKind>(body)?.kind)
}

fn unexpected_kind(kind: &str, wanted: &str) -> ClientError {
    ClientError::ReplyInvalid {
        message: format!("expected {wanted}, got a {kind:?} frame"),
    }
}

fn rejected(body: &[u8]) -> Result<ClientError, ClientError> {
    let frame = decode::<ErrorFrame>(body)?;
    Ok(ClientError::Rejected {
        code: frame.error.code,
        message: frame.error.message,
    })
}

fn check_epoch(epoch: &str) -> Result<(), ClientError> {
    let valid = epoch.len() == EPOCH_HEX_DIGITS
        && epoch
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte));
    if valid {
        Ok(())
    } else {
        Err(ClientError::ReplyInvalid {
            message: format!("the welcome's epoch is not {EPOCH_HEX_DIGITS} lowercase hex digits"),
        })
    }
}

/// The `result` of a response to `request_id`, or the failure it carries.
/// A response is either `ok` with a `result` or not with an `error`.
fn response_result(body: &[u8], request_id: u64) -> Result<Box<RawValue>, ClientError> {
    let frame = decode::<ResponseFrame>(body)?;
    if frame.request_id != request_id {
        return Err(ClientError::ReplyInvalid {
            message: format!(
                "a response to request {}, while request {request_id} is outstanding",
                frame.request_id
            ),
        });
    }
    match (frame.ok, frame.result, frame.error) {
        (true, Some(result), None) => Ok(result),
        (false, None, Some(error)) => Err(ClientError::Refused {
            code: error.code,
            message: error.message,
        }),
        _ => Err(ClientError::ReplyInvalid {
            message: "a response whose `ok` does not match its `result` and `error`".to_owned(),
        }),
    }
}
