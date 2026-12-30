//! The peer of a connected AF_UNIX stream socket, named by its audit token.
//!
//! What the kernel reports, and when (xnu, copies checked by the M2 review):
//! - `getpeereid` returns the credential the peer had when it connected.
//! - `LOCAL_PEERPID` returns the socket's `last_pid`: the last process to use
//!   the peer's end of the socket, not necessarily the one that connected
//!   (bsd/kern/uipc_usrreq.c:851-874; `last_pid` is updated on each use,
//!   bsd/kern/uipc_socket.c:400-420).
//! - `LOCAL_PEERTOKEN` is built at query time, from whichever process holds
//!   `last_pid` at that moment (bsd/kern/uipc_usrreq.c:900-934). If that
//!   process has exited, the read fails with `EINVAL`, which surfaces as
//!   [`PeerError::SocketOption`] (`socket_option_failed`).
//! - Every exec gives the process a new pidversion, which the token carries
//!   (bsd/kern/kern_exec.c:7099-7105).
//!
//! [`peer_identity`] therefore brackets its process-table and path reads
//! between two token reads and requires them to be byte-identical: the same
//! pid and pidversion held `last_pid` throughout, so nothing it read belongs
//! to another process or another exec. Another holder of the peer's
//! descriptor that uses it mid-bracket changes `last_pid`, and the read fails
//! with [`PeerError::PeerReplaced`], which is correct: the peer is ambiguous.
//!
//! What no read can detect: a peer that exits and whose pid is reused, or
//! that execs, before the first read. The token then names the new process
//! consistently. The daemon closes the exec window by reading the identity
//! again after `hello` and requiring an identical token (phase-4-contracts.md
//! "Transport").

use std::io;
use std::mem::{MaybeUninit, size_of};
use std::os::fd::{AsRawFd, BorrowedFd, RawFd};
use std::path::PathBuf;

use crate::error::PeerError;
use crate::ffi::{
    AuditToken, audit_token_to_egid, audit_token_to_euid, audit_token_to_pid,
    audit_token_to_pidversion,
};
use crate::process::{ProcessIdentity, checked_pid, executable_path, process_record};

/// The socket option name [`PeerError::SocketOption`] reports for the pid read.
pub const LOCAL_PEERPID_OPTION: &str = "LOCAL_PEERPID";
/// The socket option name [`PeerError::SocketOption`] reports for the token read.
pub const LOCAL_PEERTOKEN_OPTION: &str = "LOCAL_PEERTOKEN";

/// `sizeof(audit_token_t)`: `unsigned int val[8]` (mach/message.h).
pub const AUDIT_TOKEN_SIZE: usize = size_of::<AuditToken>();

/// An audit token's fields, read through libbsm's accessors.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AuditTokenFields {
    pub pid: libc::pid_t,
    pub euid: libc::uid_t,
    pub egid: libc::gid_t,
    /// Changes on every exec, so it tells two images of one pid apart.
    pub pidversion: libc::c_int,
}

/// What the kernel says about the peer of a connected AF_UNIX stream socket.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PeerCredentials {
    /// Effective uid of the peer when it connected (`getpeereid`).
    pub uid: u32,
    /// Effective gid of the peer when it connected (`getpeereid`).
    pub gid: u32,
    /// The socket's last user (`LOCAL_PEERPID`); equal to the token's pid.
    pub pid: i32,
    /// The peer's audit token (`LOCAL_PEERTOKEN`): the in-memory bytes of
    /// `audit_token_t`, eight native-endian `u32` words.
    pub audit_token: [u8; AUDIT_TOKEN_SIZE],
    /// The same token's fields, decoded by libbsm.
    pub audit_token_fields: AuditTokenFields,
}

/// The peer of a socket: its credentials, and the process and executable
/// they were consistently read from.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PeerIdentity {
    pub credentials: PeerCredentials,
    /// The peer process's pid plus start time.
    pub identity: ProcessIdentity,
    /// `proc_pidpath` of the peer process.
    pub executable_path: PathBuf,
}

/// Read the peer of a connected AF_UNIX stream socket: the audit token, then
/// the process record and executable path of the token's pid, then the token
/// again. The two tokens must be byte-identical, the token's pid must equal
/// `LOCAL_PEERPID` (the record is read for that pid, and `process_record`
/// rejects a record for any other pid), and the token's effective uid and gid
/// must equal `getpeereid`'s.
pub fn peer_identity(socket: BorrowedFd<'_>) -> Result<PeerIdentity, PeerError> {
    let fd = socket.as_raw_fd();
    let (uid, gid) = peer_eid(fd)?;
    let pid: libc::pid_t = local_socket_option(fd, libc::LOCAL_PEERPID, LOCAL_PEERPID_OPTION)?;
    let token = audit_token(fd)?;
    let fields = audit_token_fields(token);
    if fields.pid != pid {
        return Err(PeerError::PeerReplaced {
            fd,
            reason: "LOCAL_PEERPID and the audit token name different pids",
        });
    }
    let record = process_record(checked_pid(pid)?)?;
    let executable_path = executable_path(pid)?;
    if audit_token(fd)? != token {
        return Err(PeerError::PeerReplaced {
            fd,
            reason: "the audit token changed while the peer was read",
        });
    }
    if fields.euid != uid || fields.egid != gid {
        return Err(PeerError::InconsistentPeer {
            fd,
            uid,
            gid,
            token_euid: fields.euid,
            token_egid: fields.egid,
        });
    }
    Ok(PeerIdentity {
        credentials: PeerCredentials {
            uid,
            gid,
            pid,
            audit_token: audit_token_bytes(token),
            audit_token_fields: fields,
        },
        identity: record.identity,
        executable_path,
    })
}

fn peer_eid(fd: RawFd) -> Result<(libc::uid_t, libc::gid_t), PeerError> {
    let mut uid: libc::uid_t = 0;
    let mut gid: libc::gid_t = 0;
    // SAFETY: `fd` is a live descriptor borrowed for this call, and both
    // out-pointers reference initialized locals of the declared types.
    if unsafe { libc::getpeereid(fd, &mut uid, &mut gid) } != 0 {
        return Err(PeerError::PeerEid {
            fd,
            source: io::Error::last_os_error(),
        });
    }
    Ok((uid, gid))
}

fn audit_token(fd: RawFd) -> Result<AuditToken, PeerError> {
    local_socket_option(fd, libc::LOCAL_PEERTOKEN, LOCAL_PEERTOKEN_OPTION)
}

fn audit_token_fields(token: AuditToken) -> AuditTokenFields {
    // SAFETY: libbsm's accessors read the token passed by value and have no
    // other effect.
    unsafe {
        AuditTokenFields {
            pid: audit_token_to_pid(token),
            euid: audit_token_to_euid(token),
            egid: audit_token_to_egid(token),
            pidversion: audit_token_to_pidversion(token),
        }
    }
}

fn audit_token_bytes(token: AuditToken) -> [u8; AUDIT_TOKEN_SIZE] {
    let mut bytes = [0u8; AUDIT_TOKEN_SIZE];
    let (words, _) = bytes.as_chunks_mut::<{ size_of::<libc::c_uint>() }>();
    for (chunk, word) in words.iter_mut().zip(token.val) {
        *chunk = word.to_ne_bytes();
    }
    bytes
}

/// Option values for which every bit pattern is a valid value, so a buffer
/// the kernel filled completely can be read as one.
trait PlainOptionValue: Copy {}
impl PlainOptionValue for libc::pid_t {}
impl PlainOptionValue for AuditToken {}

/// `getsockopt(fd, SOL_LOCAL, option)` into a value of exactly `T`'s size.
fn local_socket_option<T: PlainOptionValue>(
    fd: RawFd,
    option: libc::c_int,
    name: &'static str,
) -> Result<T, PeerError> {
    let mut value = MaybeUninit::<T>::zeroed();
    let expected = size_of::<T>();
    let mut length = libc::socklen_t::try_from(expected).expect("socket option fits socklen_t");
    // SAFETY: the buffer is `length` writable bytes owned by `value`.
    let status = unsafe {
        libc::getsockopt(
            fd,
            libc::SOL_LOCAL,
            option,
            value.as_mut_ptr().cast(),
            &mut length,
        )
    };
    if status != 0 {
        return Err(PeerError::SocketOption {
            fd,
            option: name,
            source: io::Error::last_os_error(),
        });
    }
    let actual = usize::try_from(length).expect("socklen_t fits usize");
    if actual != expected {
        return Err(PeerError::SocketOptionSize {
            fd,
            option: name,
            expected,
            actual,
        });
    }
    // SAFETY: zero-initialized, fully written by the kernel (checked above),
    // and every bit pattern is valid for a `PlainOptionValue`.
    Ok(unsafe { value.assume_init() })
}
