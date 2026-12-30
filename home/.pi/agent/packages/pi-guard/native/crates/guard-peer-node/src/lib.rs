//! Node binding for `guard-peer` (D24): conversion only, no logic.
//!
//! A failure throws an Error whose `code` is `PeerError::code()`, or
//! [`INVALID_FD`] / [`CONVERSION_FAILED`] for values this layer cannot
//! convert, and whose message is the description. `error_codes()` lists every
//! code, so the TypeScript side can check its own list when the addon loads.
//! Return types are spelled `Result<T, PeerCode>`, never an alias, because
//! napi-derive recognizes the name `Result` to throw; an alias returns the
//! Error. Start times are `{ seconds, microseconds }`; the audit token is 64
//! lowercase hex digits of its in-memory bytes, alongside the fields libbsm
//! decodes from it. A peer is read only through `peer_identity`, never by
//! looking its pid up afterwards.

use std::os::fd::BorrowedFd;
use std::path::Path;

use napi::Result;
use napi_derive::napi;

/// A negative file descriptor was passed.
pub const INVALID_FD: &str = "invalid_fd";
/// A value could not be converted to its JavaScript form.
pub const CONVERSION_FAILED: &str = "conversion_failed";

/// The code a thrown Error carries as its `code` property.
#[derive(Debug, Clone, Copy)]
pub struct PeerCode(&'static str);

impl AsRef<str> for PeerCode {
    fn as_ref(&self) -> &str {
        self.0
    }
}

fn coded_error(code: &'static str, description: String) -> napi::Error<PeerCode> {
    napi::Error::new(PeerCode(code), description)
}

fn peer_error(error: guard_peer::PeerError) -> napi::Error<PeerCode> {
    coded_error(error.code(), error.to_string())
}

fn conversion_error(description: String) -> napi::Error<PeerCode> {
    coded_error(CONVERSION_FAILED, description)
}

/// Every code a function of this binding can throw.
#[napi]
pub fn error_codes() -> Vec<String> {
    guard_peer::ALL_CODES
        .iter()
        .chain([INVALID_FD, CONVERSION_FAILED].iter())
        .map(|code| (*code).to_owned())
        .collect()
}

#[napi(object)]
pub struct FdArgs {
    pub fd: i32,
}

#[napi(object)]
pub struct PidArgs {
    pub pid: i32,
}

#[napi(object)]
pub struct StartTime {
    pub seconds: u32,
    pub microseconds: u32,
}

#[napi(object)]
pub struct AuditTokenFields {
    pub pid: i32,
    pub euid: u32,
    pub egid: u32,
    pub pidversion: i32,
}

#[napi(object)]
pub struct PeerCredentials {
    pub uid: u32,
    pub gid: u32,
    pub pid: i32,
    pub audit_token: String,
    pub audit_token_fields: AuditTokenFields,
}

#[napi(object)]
pub struct PeerIdentity {
    pub credentials: PeerCredentials,
    pub identity: ProcessIdentity,
    pub executable_path: String,
}

#[napi(object)]
pub struct ProcessInfo {
    pub pid: i32,
    pub ppid: i32,
    pub uid: u32,
    pub start_time: StartTime,
    pub executable_path: String,
}

#[napi(object)]
pub struct ProcessIdentity {
    pub pid: i32,
    pub start_time: StartTime,
}

fn start_time(time: guard_peer::StartTime) -> Result<StartTime, PeerCode> {
    Ok(StartTime {
        seconds: u32::try_from(time.seconds)
            .map_err(|_| conversion_error(format!("start time {time:?} exceeds u32 seconds")))?,
        microseconds: time.microseconds,
    })
}

fn process_identity(identity: guard_peer::ProcessIdentity) -> Result<ProcessIdentity, PeerCode> {
    Ok(ProcessIdentity {
        pid: identity.pid,
        start_time: start_time(identity.start_time)?,
    })
}

fn utf8_path(path: &Path) -> Result<String, PeerCode> {
    path.to_str()
        .map(str::to_owned)
        .ok_or_else(|| conversion_error(format!("executable path {path:?} is not UTF-8")))
}

#[napi]
pub fn peer_identity(args: FdArgs) -> Result<PeerIdentity, PeerCode> {
    if args.fd < 0 {
        return Err(coded_error(
            INVALID_FD,
            format!("{} is not a file descriptor", args.fd),
        ));
    }
    // SAFETY: the fd is non-negative, and the caller keeps its socket open for
    // this synchronous call.
    let socket = unsafe { BorrowedFd::borrow_raw(args.fd) };
    let peer = guard_peer::peer_identity(socket).map_err(peer_error)?;
    let credentials = peer.credentials;
    let fields = credentials.audit_token_fields;
    Ok(PeerIdentity {
        credentials: PeerCredentials {
            uid: credentials.uid,
            gid: credentials.gid,
            pid: credentials.pid,
            audit_token: credentials
                .audit_token
                .iter()
                .map(|byte| format!("{byte:02x}"))
                .collect(),
            audit_token_fields: AuditTokenFields {
                pid: fields.pid,
                euid: fields.euid,
                egid: fields.egid,
                pidversion: fields.pidversion,
            },
        },
        identity: process_identity(peer.identity)?,
        executable_path: utf8_path(&peer.executable_path)?,
    })
}

#[napi]
pub fn process_info(args: PidArgs) -> Result<ProcessInfo, PeerCode> {
    let info = guard_peer::process_info(args.pid).map_err(peer_error)?;
    Ok(ProcessInfo {
        pid: info.pid,
        ppid: info.ppid,
        uid: info.uid,
        start_time: start_time(info.start_time)?,
        executable_path: utf8_path(&info.executable_path)?,
    })
}

#[napi(object)]
pub struct AncestryArgs {
    pub expected: ProcessIdentity,
}

#[napi]
pub fn ancestry(args: AncestryArgs) -> Result<Vec<ProcessIdentity>, PeerCode> {
    let expected = args.expected;
    guard_peer::ancestry(guard_peer::ProcessIdentity {
        pid: expected.pid,
        start_time: guard_peer::StartTime {
            seconds: u64::from(expected.start_time.seconds),
            microseconds: expected.start_time.microseconds,
        },
    })
    .map_err(peer_error)?
    .into_iter()
    .map(process_identity)
    .collect()
}
