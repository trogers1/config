use std::ffi::OsString;
use std::io;
use std::mem::{MaybeUninit, size_of};
use std::os::unix::ffi::OsStringExt;
use std::path::PathBuf;

use crate::error::PeerError;
use crate::ffi::{KinfoProc, SZOMB};

/// launchd, the root of every user process's ancestry.
pub const LAUNCHD_PID: libc::pid_t = 1;

/// When a process started (`kp_proc.p_starttime`). Ordered chronologically.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct StartTime {
    pub seconds: u64,
    pub microseconds: u32,
}

/// A process named so that a reused pid never matches: pid plus start time.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct ProcessIdentity {
    pub pid: libc::pid_t,
    pub start_time: StartTime,
}

/// What the kernel reports about one live process.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProcessInfo {
    pub pid: libc::pid_t,
    pub ppid: libc::pid_t,
    /// Effective uid (`kp_eproc.e_ucred.cr_uid`).
    pub uid: libc::uid_t,
    pub start_time: StartTime,
    /// `proc_pidpath`: the executable's absolute path.
    pub executable_path: PathBuf,
}

impl ProcessInfo {
    pub fn identity(&self) -> ProcessIdentity {
        ProcessIdentity {
            pid: self.pid,
            start_time: self.start_time,
        }
    }
}

/// One read of a live process's kernel record.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct ProcessRecord {
    pub(crate) identity: ProcessIdentity,
    pub(crate) ppid: libc::pid_t,
    pub(crate) uid: libc::uid_t,
}

/// Only positive pids name user processes; 0 is the kernel and negative
/// values are process groups to the kernel APIs.
pub(crate) fn checked_pid(pid: libc::pid_t) -> Result<libc::pid_t, PeerError> {
    if pid > 0 {
        Ok(pid)
    } else {
        Err(PeerError::InvalidPid { pid })
    }
}

/// `sysctl(KERN_PROC_PID)` for one live process. An unknown pid, or one that
/// has exited and awaits reaping, is `ProcessNotFound`.
pub(crate) fn process_record(pid: libc::pid_t) -> Result<ProcessRecord, PeerError> {
    let mut record = MaybeUninit::<KinfoProc>::zeroed();
    let expected = size_of::<KinfoProc>();
    let mut length = expected;
    let mut name = [libc::CTL_KERN, libc::KERN_PROC, libc::KERN_PROC_PID, pid];
    // SAFETY: `name` has the 4 entries passed, and the output buffer is
    // `length` writable bytes owned by `record`.
    let status = unsafe {
        libc::sysctl(
            name.as_mut_ptr(),
            4,
            record.as_mut_ptr().cast(),
            &mut length,
            std::ptr::null_mut(),
            0,
        )
    };
    if status != 0 {
        return Err(PeerError::ProcessTable {
            pid,
            source: io::Error::last_os_error(),
        });
    }
    // The kernel reports an unknown pid as success with nothing written.
    if length == 0 {
        return Err(PeerError::ProcessNotFound { pid });
    }
    if length != expected {
        return Err(PeerError::ProcessTableSize {
            pid,
            expected,
            actual: length,
        });
    }
    // SAFETY: zero-initialized and fully written (checked above); the struct
    // holds only integers and byte arrays.
    let record = unsafe { record.assume_init() };
    if record.p_pid != pid {
        return Err(PeerError::CorruptProcessTable {
            pid,
            field: "p_pid",
        });
    }
    if record.p_stat == SZOMB {
        return Err(PeerError::ProcessNotFound { pid });
    }
    let start_time = StartTime {
        seconds: u64::try_from(record.p_starttime.tv_sec).map_err(|_| {
            PeerError::CorruptProcessTable {
                pid,
                field: "p_starttime.tv_sec",
            }
        })?,
        microseconds: u32::try_from(record.p_starttime.tv_usec).map_err(|_| {
            PeerError::CorruptProcessTable {
                pid,
                field: "p_starttime.tv_usec",
            }
        })?,
    };
    Ok(ProcessRecord {
        identity: ProcessIdentity { pid, start_time },
        // launchd's parent is the kernel (pid 0).
        ppid: record.e_ppid,
        uid: record.cr_uid,
    })
}

pub(crate) fn executable_path(pid: libc::pid_t) -> Result<PathBuf, PeerError> {
    let capacity = usize::try_from(libc::PROC_PIDPATHINFO_MAXSIZE).expect("constant fits usize");
    let mut buffer = vec![0u8; capacity];
    let size = u32::try_from(capacity).expect("constant fits u32");
    // SAFETY: the buffer is `size` writable bytes.
    let written = unsafe { libc::proc_pidpath(pid, buffer.as_mut_ptr().cast(), size) };
    if written <= 0 {
        let source = io::Error::last_os_error();
        return Err(match source.raw_os_error() {
            Some(libc::ESRCH) => PeerError::ProcessNotFound { pid },
            _ => PeerError::ExecutablePath { pid, source },
        });
    }
    buffer.truncate(usize::try_from(written).expect("positive c_int fits usize"));
    Ok(PathBuf::from(OsString::from_vec(buffer)))
}

/// The pid-plus-start-time identity of a live process.
pub fn process_identity(pid: libc::pid_t) -> Result<ProcessIdentity, PeerError> {
    Ok(process_record(checked_pid(pid)?)?.identity)
}

/// Parent, uid, start time and executable path of a live process. The path
/// read is bracketed by two record reads, and any difference between them
/// (start time, parent or uid) is `ProcessReplaced`. An exec by the same
/// process between the reads keeps its start time and parent, so it is not
/// detected: the path may be the image after that exec. A socket peer is
/// read with `peer_identity` instead, whose audit-token bracket detects an
/// exec through the token's pidversion.
pub fn process_info(pid: libc::pid_t) -> Result<ProcessInfo, PeerError> {
    let pid = checked_pid(pid)?;
    let before = process_record(pid)?;
    let executable_path = executable_path(pid)?;
    if process_record(pid)? != before {
        return Err(PeerError::ProcessReplaced { pid });
    }
    Ok(ProcessInfo {
        pid,
        ppid: before.ppid,
        uid: before.uid,
        start_time: before.identity.start_time,
        executable_path,
    })
}

/// The chain from `expected` up to launchd, nearest first, each entry a
/// pid-plus-start-time identity. The walk starts from a known identity, never
/// a bare pid: the first record must match `expected` (else
/// `ProcessReplaced`), and is read again after the walk and must not have
/// changed, so the chain belongs to that process. An ancestor that exits
/// mid-walk, or whose pid was reused (it started no earlier than its child),
/// fails the walk: a partial chain is never returned as complete. Start times
/// strictly decrease along the chain, so the walk always ends.
pub fn ancestry(expected: ProcessIdentity) -> Result<Vec<ProcessIdentity>, PeerError> {
    let pid = checked_pid(expected.pid)?;
    let first = process_record(pid)?;
    if first.identity != expected {
        return Err(PeerError::ProcessReplaced { pid });
    }
    let mut current = first;
    let mut chain = vec![current.identity];
    while current.identity.pid != LAUNCHD_PID {
        let child = current.identity;
        if current.ppid <= 0 {
            return Err(PeerError::UnexpectedRoot { process: child });
        }
        current = process_record(current.ppid).map_err(|error| match error {
            PeerError::ProcessNotFound { pid } => PeerError::AncestorVanished { pid, child },
            other => other,
        })?;
        if current.identity.start_time >= child.start_time {
            return Err(PeerError::AncestorReplaced {
                ancestor: current.identity,
                child,
            });
        }
        chain.push(current.identity);
    }
    if process_record(pid)? != first {
        return Err(PeerError::ProcessReplaced { pid });
    }
    Ok(chain)
}
