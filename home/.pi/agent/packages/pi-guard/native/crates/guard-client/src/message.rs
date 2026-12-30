//! The messages on the wire, as closed serde shapes: an unknown field or an
//! unknown code fails to parse instead of being ignored.

use serde::{Deserialize, Deserializer, Serialize};
use serde_json::value::RawValue;

/// The protocol major version this client speaks (`handshake.json`).
pub const PROTOCOL_VERSION: u32 = 1;

/// The longest `client.name` or `client.version` a hello may carry.
pub const MAX_SOFTWARE_FIELD_LENGTH: usize = 256;

/// An epoch is this many lowercase hex digits (128 bits).
pub const EPOCH_HEX_DIGITS: usize = 32;

/// The literal `type` every frame of one kind carries. A frame is routed on
/// its `type` first, so these only keep `deny_unknown_fields` honest.
macro_rules! frame_type {
    ($name:ident, $wire:literal) => {
        #[derive(Debug, Clone, Copy, Serialize, Deserialize)]
        pub(crate) enum $name {
            #[serde(rename = $wire)]
            Only,
        }
    };
}

frame_type!(HelloType, "hello");
frame_type!(WelcomeType, "welcome");
frame_type!(ErrorType, "error");
frame_type!(RequestType, "request");
frame_type!(ResponseType, "response");

/// Who is connecting: which socket and which methods (D25).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Role {
    Adapter,
    Exec,
    Approver,
}

#[derive(Debug, Serialize)]
pub(crate) struct Software<'a> {
    pub name: &'a str,
    pub version: &'a str,
}

#[derive(Debug, Serialize)]
pub(crate) struct HelloFrame<'a> {
    #[serde(rename = "type")]
    pub kind: HelloType,
    pub protocol: u32,
    pub role: Role,
    pub client: Software<'a>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DaemonMode {
    Cooperative,
    Dev,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DaemonInfo {
    pub version: String,
    pub mode: DaemonMode,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct WelcomeFrame {
    #[serde(rename = "type")]
    pub _kind: WelcomeType,
    /// Checked through [`ProtocolProbe`] before this shape is parsed.
    #[serde(rename = "protocol")]
    pub _protocol: u32,
    pub epoch: String,
    pub daemon: DaemonInfo,
}

/// A code on an `error` frame: a protocol violation that ends the connection
/// (`error.json`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ConnectionErrorCode {
    ProtocolMismatch,
    HandshakeRequired,
    MalformedFrame,
    FrameTooLarge,
    InvalidMessage,
    RoleNotAllowed,
    PeerNotAuthorized,
    TooManyApprovers,
    TooManyConnections,
    DuplicateRequestId,
    UnknownMethod,
    InternalError,
}

impl ConnectionErrorCode {
    pub const ALL: [ConnectionErrorCode; 12] = [
        ConnectionErrorCode::ProtocolMismatch,
        ConnectionErrorCode::HandshakeRequired,
        ConnectionErrorCode::MalformedFrame,
        ConnectionErrorCode::FrameTooLarge,
        ConnectionErrorCode::InvalidMessage,
        ConnectionErrorCode::RoleNotAllowed,
        ConnectionErrorCode::PeerNotAuthorized,
        ConnectionErrorCode::TooManyApprovers,
        ConnectionErrorCode::TooManyConnections,
        ConnectionErrorCode::DuplicateRequestId,
        ConnectionErrorCode::UnknownMethod,
        ConnectionErrorCode::InternalError,
    ];

    /// The code as it appears on the wire.
    pub fn as_str(self) -> &'static str {
        match self {
            ConnectionErrorCode::ProtocolMismatch => "protocol_mismatch",
            ConnectionErrorCode::HandshakeRequired => "handshake_required",
            ConnectionErrorCode::MalformedFrame => "malformed_frame",
            ConnectionErrorCode::FrameTooLarge => "frame_too_large",
            ConnectionErrorCode::InvalidMessage => "invalid_message",
            ConnectionErrorCode::RoleNotAllowed => "role_not_allowed",
            ConnectionErrorCode::PeerNotAuthorized => "peer_not_authorized",
            ConnectionErrorCode::TooManyApprovers => "too_many_approvers",
            ConnectionErrorCode::TooManyConnections => "too_many_connections",
            ConnectionErrorCode::DuplicateRequestId => "duplicate_request_id",
            ConnectionErrorCode::UnknownMethod => "unknown_method",
            ConnectionErrorCode::InternalError => "internal_error",
        }
    }
}

/// A code on a failed response. Only the `exec` role's one method,
/// `exec.redeem`, is spoken today, so these are its codes in `response.json`;
/// a code outside this set is a reply the client refuses.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ResponseErrorCode {
    TicketInvalid,
    TicketUsed,
    PeerNotAuthorized,
    CallCancelled,
    StaleRevision,
    UnknownSession,
    NotImplemented,
    InternalError,
}

impl ResponseErrorCode {
    pub const ALL: [ResponseErrorCode; 8] = [
        ResponseErrorCode::TicketInvalid,
        ResponseErrorCode::TicketUsed,
        ResponseErrorCode::PeerNotAuthorized,
        ResponseErrorCode::CallCancelled,
        ResponseErrorCode::StaleRevision,
        ResponseErrorCode::UnknownSession,
        ResponseErrorCode::NotImplemented,
        ResponseErrorCode::InternalError,
    ];

    /// The code as it appears on the wire.
    pub fn as_str(self) -> &'static str {
        match self {
            ResponseErrorCode::TicketInvalid => "ticket_invalid",
            ResponseErrorCode::TicketUsed => "ticket_used",
            ResponseErrorCode::PeerNotAuthorized => "peer_not_authorized",
            ResponseErrorCode::CallCancelled => "call_cancelled",
            ResponseErrorCode::StaleRevision => "stale_revision",
            ResponseErrorCode::UnknownSession => "unknown_session",
            ResponseErrorCode::NotImplemented => "not_implemented",
            ResponseErrorCode::InternalError => "internal_error",
        }
    }
}

/// A field that is either absent or present with a real value: JSON `null`
/// is a failure, not an absent field, as in the schemas.
fn present<'de, D, T>(deserializer: D) -> Result<Option<T>, D::Error>
where
    D: Deserializer<'de>,
    T: Deserialize<'de>,
{
    T::deserialize(deserializer).map(Some)
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct ErrorBody<Code> {
    pub code: Code,
    pub message: String,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(crate) struct ErrorFrame {
    #[serde(rename = "type")]
    pub _kind: ErrorType,
    /// Read to keep the shape closed; the daemon closes after an error frame,
    /// so there is no later request it could be correlated with.
    #[serde(rename = "requestId", default, deserialize_with = "present")]
    pub _request_id: Option<u64>,
    pub error: ErrorBody<ConnectionErrorCode>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RequestFrame<'a, Params: Serialize> {
    #[serde(rename = "type")]
    pub kind: RequestType,
    pub request_id: u64,
    pub method: &'a str,
    pub params: &'a Params,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(crate) struct ResponseFrame {
    #[serde(rename = "type")]
    pub _kind: ResponseType,
    pub request_id: u64,
    pub ok: bool,
    #[serde(default, deserialize_with = "present")]
    pub result: Option<Box<RawValue>>,
    #[serde(default, deserialize_with = "present")]
    pub error: Option<ErrorBody<ResponseErrorCode>>,
}

/// Only the `protocol` of a welcome, which a client of another major
/// version must be able to read from a welcome it cannot otherwise parse.
#[derive(Debug, Deserialize)]
pub(crate) struct ProtocolProbe {
    pub protocol: u32,
}

/// Only the `type` of a frame, to route it to its closed shape.
#[derive(Debug, Deserialize)]
pub(crate) struct FrameKind {
    #[serde(rename = "type")]
    pub kind: String,
}
