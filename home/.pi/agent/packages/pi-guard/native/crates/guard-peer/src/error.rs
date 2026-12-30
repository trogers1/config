use std::io;
use std::os::fd::RawFd;

use crate::process::ProcessIdentity;

/// Every way peer or process inspection can fail. Nothing here is recovered
/// from silently: a caller that cannot establish an identity must deny.
#[derive(Debug, thiserror::Error)]
pub enum PeerError {
    #[error("{pid} is not a valid user process id")]
    InvalidPid { pid: libc::pid_t },

    #[error("getpeereid failed on fd {fd}: {source}")]
    PeerEid { fd: RawFd, source: io::Error },

    #[error("getsockopt(SOL_LOCAL, {option}) failed on fd {fd}: {source}")]
    SocketOption {
        fd: RawFd,
        option: &'static str,
        source: io::Error,
    },

    #[error(
        "getsockopt(SOL_LOCAL, {option}) on fd {fd} returned {actual} bytes, expected {expected}"
    )]
    SocketOptionSize {
        fd: RawFd,
        option: &'static str,
        expected: usize,
        actual: usize,
    },

    #[error("process {pid} does not exist or has exited")]
    ProcessNotFound { pid: libc::pid_t },

    #[error("sysctl(KERN_PROC_PID) failed for pid {pid}: {source}")]
    ProcessTable { pid: libc::pid_t, source: io::Error },

    #[error("sysctl(KERN_PROC_PID) for pid {pid} returned {actual} bytes, expected {expected}")]
    ProcessTableSize {
        pid: libc::pid_t,
        expected: usize,
        actual: usize,
    },

    #[error("sysctl(KERN_PROC_PID) for pid {pid} reported an impossible {field}")]
    CorruptProcessTable {
        pid: libc::pid_t,
        field: &'static str,
    },

    #[error("proc_pidpath failed for pid {pid}: {source}")]
    ExecutablePath { pid: libc::pid_t, source: io::Error },

    #[error(
        "pid {pid} is not the expected process, or its record (start time, parent or uid) changed while it was inspected"
    )]
    ProcessReplaced { pid: libc::pid_t },

    #[error("ancestor {pid} of {child:?} exited during the ancestry walk")]
    AncestorVanished {
        pid: libc::pid_t,
        child: ProcessIdentity,
    },

    #[error(
        "ancestor {ancestor:?} started no earlier than its child {child:?}, so the pid was reused"
    )]
    AncestorReplaced {
        ancestor: ProcessIdentity,
        child: ProcessIdentity,
    },

    #[error("{process:?} has no parent but is not launchd")]
    UnexpectedRoot { process: ProcessIdentity },

    #[error("the peer on fd {fd} changed while it was read: {reason}")]
    PeerReplaced { fd: RawFd, reason: &'static str },

    #[error(
        "the peer on fd {fd} connected as uid {uid} gid {gid}, but its audit token says euid {token_euid} egid {token_egid}"
    )]
    InconsistentPeer {
        fd: RawFd,
        uid: libc::uid_t,
        gid: libc::gid_t,
        token_euid: libc::uid_t,
        token_egid: libc::gid_t,
    },
}

/// One table names each variant's code. It generates [`PeerError::code`],
/// [`ALL_CODES`] and a constant per code in [`code`], so the three cannot
/// drift apart, and the match it builds is exhaustive, so a new variant
/// without a row does not compile. Codes must also be distinct: guard-exec,
/// the approver and the shims link this crate directly, so Rust checks that
/// under `cargo test` (tests/error_codes.rs); the Node binding's load check
/// catches a duplicate there too.
macro_rules! peer_error_codes {
    ($($variant:ident => $constant:ident => $code:literal,)+) => {
        /// The code of each [`PeerError`] variant, by name.
        pub mod code {
            $(
                #[doc = concat!("The code of `PeerError::", stringify!($variant), "`.")]
                pub const $constant: &str = $code;
            )+
        }

        /// Every code [`PeerError::code`] returns, one per variant.
        pub const ALL_CODES: &[&str] = &[$(code::$constant,)+];

        impl PeerError {
            /// A stable machine-readable code for each variant, for bindings.
            pub fn code(&self) -> &'static str {
                match self {
                    $(Self::$variant { .. } => code::$constant,)+
                }
            }
        }
    };
}

peer_error_codes! {
    InvalidPid => INVALID_PID => "invalid_pid",
    PeerEid => PEER_EID_FAILED => "peer_eid_failed",
    SocketOption => SOCKET_OPTION_FAILED => "socket_option_failed",
    SocketOptionSize => SOCKET_OPTION_SIZE => "socket_option_size",
    ProcessNotFound => PROCESS_NOT_FOUND => "process_not_found",
    ProcessTable => PROCESS_TABLE_FAILED => "process_table_failed",
    ProcessTableSize => PROCESS_TABLE_SIZE => "process_table_size",
    CorruptProcessTable => CORRUPT_PROCESS_TABLE => "corrupt_process_table",
    ExecutablePath => EXECUTABLE_PATH_FAILED => "executable_path_failed",
    ProcessReplaced => PROCESS_REPLACED => "process_replaced",
    AncestorVanished => ANCESTOR_VANISHED => "ancestor_vanished",
    AncestorReplaced => ANCESTOR_REPLACED => "ancestor_replaced",
    UnexpectedRoot => UNEXPECTED_ROOT => "unexpected_root",
    PeerReplaced => PEER_REPLACED => "peer_replaced",
    InconsistentPeer => INCONSISTENT_PEER => "inconsistent_peer",
}
