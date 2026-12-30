use crate::message::{ConnectionErrorCode, ResponseErrorCode};
use std::fmt;
use std::path::PathBuf;

/// Which way an oversized frame was going.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Direction {
    /// The client refused to send it.
    Sent,
    /// The daemon declared it.
    Received,
}

/// Why a daemon exchange failed. [`code`](ClientError::code) is stable: it is
/// the daemon's own code verbatim when the daemon refused, and one of this
/// client's `daemon_*` codes (or `frame_too_large` / `protocol_mismatch` when
/// the client found the problem itself) otherwise.
#[derive(Debug)]
pub enum ClientError {
    /// The client's own hello fields are not valid (empty, or too long).
    ClientInfoInvalid { message: String },
    /// Nothing accepted the connection at the socket path.
    Unreachable { socket: PathBuf, message: String },
    /// The daemon closed the connection before the reply was complete.
    Closed {
        during: &'static str,
        partial_frame: bool,
    },
    /// The exchange did not finish within its deadline.
    Timeout { during: &'static str },
    /// A socket read or write failed for another reason.
    Io {
        during: &'static str,
        message: String,
    },
    /// A frame is over the 1 MiB cap.
    FrameTooLarge { length: usize, direction: Direction },
    /// A frame is not what the protocol allows: not UTF-8 or JSON, not a
    /// closed shape, an unknown code, an unexpected kind, or an answer to
    /// another request.
    ReplyInvalid { message: String },
    /// The welcome's protocol major is not this client's.
    ProtocolMismatch { found: u32 },
    /// The daemon sent an `error` frame and is closing the connection.
    Rejected {
        code: ConnectionErrorCode,
        message: String,
    },
    /// The daemon answered the request with a failed response.
    Refused {
        code: ResponseErrorCode,
        message: String,
    },
}

impl ClientError {
    pub fn code(&self) -> &'static str {
        match self {
            ClientError::ClientInfoInvalid { .. } => "client_info_invalid",
            ClientError::Unreachable { .. } => "daemon_unreachable",
            ClientError::Closed { .. } => "daemon_closed",
            ClientError::Timeout { .. } => "daemon_timeout",
            ClientError::Io { .. } => "daemon_io_failed",
            ClientError::FrameTooLarge { .. } => "frame_too_large",
            ClientError::ReplyInvalid { .. } => "daemon_reply_invalid",
            ClientError::ProtocolMismatch { .. } => "protocol_mismatch",
            ClientError::Rejected { code, .. } => code.as_str(),
            ClientError::Refused { code, .. } => code.as_str(),
        }
    }
}

impl fmt::Display for ClientError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            ClientError::ClientInfoInvalid { message } => {
                write!(f, "invalid client name or version: {message}")
            }
            ClientError::Unreachable { socket, message } => {
                write!(f, "cannot connect to the daemon at {socket:?}: {message}")
            }
            ClientError::Closed {
                during,
                partial_frame: true,
            } => write!(
                f,
                "the daemon closed the connection in the middle of a frame during {during}"
            ),
            ClientError::Closed {
                during,
                partial_frame: false,
            } => write!(f, "the daemon closed the connection during {during}"),
            ClientError::Timeout { during } => {
                write!(f, "the daemon did not finish {during} in time")
            }
            ClientError::Io { during, message } => {
                write!(f, "socket failure during {during}: {message}")
            }
            ClientError::FrameTooLarge {
                length,
                direction: Direction::Sent,
            } => write!(
                f,
                "refusing to send a frame of {length} bytes (over the cap)"
            ),
            ClientError::FrameTooLarge {
                length,
                direction: Direction::Received,
            } => write!(
                f,
                "the daemon declared a frame of {length} bytes (over the cap)"
            ),
            ClientError::ReplyInvalid { message } => {
                write!(f, "the daemon sent an invalid frame: {message}")
            }
            ClientError::ProtocolMismatch { found } => write!(
                f,
                "the daemon speaks protocol {found}, not {}",
                crate::PROTOCOL_VERSION
            ),
            ClientError::Rejected { code, message } => {
                write!(
                    f,
                    "the daemon refused the connection ({}): {message}",
                    code.as_str()
                )
            }
            ClientError::Refused { code, message } => {
                write!(
                    f,
                    "the daemon refused the request ({}): {message}",
                    code.as_str()
                )
            }
        }
    }
}

impl std::error::Error for ClientError {}
