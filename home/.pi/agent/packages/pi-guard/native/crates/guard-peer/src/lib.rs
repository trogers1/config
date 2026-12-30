//! Kernel peer identity and process ancestry for pi-guard (decision D24).
//!
//! The daemon learns who is on the other end of a Unix socket from the
//! kernel, never from what the client says, and never by looking a bare pid
//! up later: [`peer_identity`] reads the peer's audit token
//! (`LOCAL_PEERTOKEN`), its process record and executable path, then the
//! token again, and requires both tokens to be byte-identical and to agree
//! with `LOCAL_PEERPID` and `getpeereid`. Processes are identified by pid plus
//! start time, never by pid alone, so a reused pid is never mistaken for the
//! process that held it.
//!
//! `LOCAL_PEERPID` and `LOCAL_PEERTOKEN` describe the socket's `last_pid`,
//! the last process to use the peer's end, and the token is built at query
//! time from whichever process holds that pid (xnu
//! bsd/kern/uipc_usrreq.c:851-874 and 900-934, bsd/kern/uipc_socket.c:400-420).
//! `getpeereid` is the connect-time credential. Every exec gets a new
//! pidversion (bsd/kern/kern_exec.c:7099-7105), which the token carries, so
//! the bracket detects an exec or a pid change while it reads. It cannot
//! detect pid reuse or an exec before its first read. Another holder of the
//! peer's descriptor that uses it mid-bracket gets `PeerReplaced`, which is
//! correct. If the last user has exited, the token read fails with `EINVAL`
//! and surfaces as `socket_option_failed`. `peer.rs` has the details.
//!
//! This crate has no Node types: `guard-exec`, the approver UI, the hook
//! shims and a later Rust daemon link it directly; the Node daemon reaches it
//! through the thin `guard-peer-node` binding.
//!
//! FFI comes from the `libc` crate where it declares the item, with values
//! checked against the macOS SDK headers (`xcrun --show-sdk-path`):
//! - `sys/un.h`: `SOL_LOCAL` 0, `LOCAL_PEERPID` 2, `LOCAL_PEERTOKEN` 6.
//! - `sys/proc_info.h`: `PROC_PIDPATHINFO_MAXSIZE` (4 * `MAXPATHLEN` = 4096).
//! - `libproc.h`: `proc_pidpath`.
//! - `sys/sysctl.h`: `CTL_KERN`, `KERN_PROC` 14, `KERN_PROC_PID` 1.
//! - `mach/message.h`: `audit_token_t` is `unsigned int val[8]` (32 bytes).
//! - `bsm/libbsm.h`: `audit_token_to_pid`, `_euid`, `_egid`, `_pidversion`.
//!
//! `struct kinfo_proc`, `audit_token_t` and the libbsm accessors, which
//! `libc` lacks, are declared in `ffi.rs`.

#[cfg(not(target_os = "macos"))]
compile_error!("guard-peer supports macOS only (LOCAL_PEERPID, LOCAL_PEERTOKEN and libproc)");

mod error;
mod ffi;
mod peer;
mod process;

pub use error::{ALL_CODES, PeerError, code};
pub use peer::{
    AUDIT_TOKEN_SIZE, AuditTokenFields, LOCAL_PEERPID_OPTION, LOCAL_PEERTOKEN_OPTION,
    PeerCredentials, PeerIdentity, peer_identity,
};
pub use process::{
    LAUNCHD_PID, ProcessIdentity, ProcessInfo, StartTime, ancestry, process_identity, process_info,
};
