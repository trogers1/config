//! macOS FFI the `libc` crate does not declare.
//!
//! `struct kinfo_proc` (sys/sysctl.h), returned by
//! `sysctl({CTL_KERN, KERN_PROC, KERN_PROC_PID, pid})`. Only the fields this
//! crate reads are named; the rest are opaque padding. The offsets were
//! measured with `offsetof` against the macOS SDK headers
//! (`xcrun --show-sdk-path`) and are pinned by the assertions below:
//! - `kp_proc.p_un.__p_starttime` (sys/proc.h, `struct extern_proc`): 0
//! - `kp_proc.p_stat`: 36
//! - `kp_proc.p_pid`: 40
//! - `kp_eproc.e_ucred.cr_uid` (sys/sysctl.h `struct eproc`, sys/ucred.h
//!   `struct _ucred`): 420
//! - `kp_eproc.e_ppid`: 560
//! - `sizeof(struct kinfo_proc)`: 648, alignment 8
//!
//! `audit_token_t` (mach/message.h: `unsigned int val[8]`) and libbsm's
//! accessors for it (bsm/libbsm.h), which take the token by value. Its fields
//! are read only through those accessors, never by word index.
//!
//! `sysctl(KERN_PROC_PID)` is used rather than
//! `proc_pidinfo(PROC_PIDTBSDINFO)` because the latter fails with EPERM for
//! any process of another uid (launchd, `login`, `sudo`), so it cannot walk an
//! ancestry to launchd, nor serve a daemon running as another user.

use std::mem::{offset_of, size_of};

/// `SZOMB` (sys/proc.h): the process has exited and awaits its parent's wait.
pub const SZOMB: libc::c_char = 5;

#[repr(C)]
pub struct KinfoProc {
    pub p_starttime: libc::timeval,
    _before_p_stat: [u8; 20],
    pub p_stat: libc::c_char,
    _before_p_pid: [u8; 3],
    pub p_pid: libc::pid_t,
    _before_cr_uid: [u8; 376],
    pub cr_uid: libc::uid_t,
    _before_e_ppid: [u8; 136],
    pub e_ppid: libc::pid_t,
    _tail: [u8; 84],
}

const _: () = {
    assert!(size_of::<KinfoProc>() == 648);
    assert!(align_of::<KinfoProc>() == 8);
    assert!(offset_of!(KinfoProc, p_starttime) == 0);
    assert!(offset_of!(KinfoProc, p_stat) == 36);
    assert!(offset_of!(KinfoProc, p_pid) == 40);
    assert!(offset_of!(KinfoProc, cr_uid) == 420);
    assert!(offset_of!(KinfoProc, e_ppid) == 560);
};

/// `audit_token_t` (mach/message.h), passed by value as libbsm expects.
#[repr(C)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AuditToken {
    pub val: [libc::c_uint; 8],
}

const _: () = assert!(size_of::<AuditToken>() == 32);

#[link(name = "bsm")]
unsafe extern "C" {
    pub fn audit_token_to_pid(token: AuditToken) -> libc::pid_t;
    pub fn audit_token_to_euid(token: AuditToken) -> libc::uid_t;
    pub fn audit_token_to_egid(token: AuditToken) -> libc::gid_t;
    pub fn audit_token_to_pidversion(token: AuditToken) -> libc::c_int;
}
