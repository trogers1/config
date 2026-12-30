//! A client for the pi-guard daemon protocol (D25), as `guard-exec` and the
//! later Rust clients speak it. The TypeBox schemas in `modules/protocol.lib/`
//! are the source of truth; `schemas/protocol/*.json` is their emitted form,
//! and this crate's drift tests compare the constants and code sets below with
//! those files.
//!
//! A [`Connection`] connects to a daemon socket, says `hello`, checks the
//! `welcome`, and then sends one request at a time, strictly: every frame the
//! daemon sends is parsed against a closed shape, and anything else (an
//! unknown field, an unknown error code, a response to another request, an
//! `event` frame, a bad frame) is a [`ClientError`] with a stable
//! [`code`](ClientError::code), never a guess. Every handshake and every
//! request has a deadline for the whole exchange, so a daemon that drips
//! bytes cannot hold a client forever.

mod connection;
mod error;
mod frame;
mod message;

pub use connection::{ClientInfo, ConnectRequest, Connection};
pub use error::{ClientError, Direction};
pub use frame::MAX_FRAME_BYTES;
pub use message::{
    ConnectionErrorCode, DaemonInfo, DaemonMode, EPOCH_HEX_DIGITS, MAX_SOFTWARE_FIELD_LENGTH,
    PROTOCOL_VERSION, ResponseErrorCode, Role,
};
