//! Kernel process identity and event-driven owner lifetime. No idle process polling.
use crate::EngineError;
use serde::{Deserialize, Serialize};
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};

#[derive(Clone, Debug, Eq, PartialEq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProcessOwnerIdentity {
    pub pid: i32,
    pub uid: u32,
    pub start_seconds: u64,
    pub start_microseconds: u64,
}
fn error(message: &str) -> EngineError {
    crate::perception::error("session_owner_unavailable", message)
}

#[cfg(target_os = "macos")]
pub(crate) fn bsd_info(pid: i32) -> Result<libc::proc_bsdinfo, Option<i32>> {
    let mut info = std::mem::MaybeUninit::<libc::proc_bsdinfo>::zeroed();
    // SAFETY: errno is thread-local. Clear stale errno so only this kernel query can
    // prove ESRCH; other failures must remain unavailable rather than claimed exits.
    unsafe {
        *libc::__error() = 0;
    }
    // SAFETY: fixed public proc_info ABI and a live exact-size writable buffer. Only
    // the exact successful result is read, and identity is not derived from a basename.
    let count = unsafe {
        libc::proc_pidinfo(
            pid,
            libc::PROC_PIDTBSDINFO,
            0,
            info.as_mut_ptr().cast(),
            size_of::<libc::proc_bsdinfo>() as i32,
        )
    };
    if count != size_of::<libc::proc_bsdinfo>() as i32 {
        return Err((count <= 0)
            .then(|| std::io::Error::last_os_error().raw_os_error())
            .flatten());
    }
    // SAFETY: the kernel returned the complete initialized structure.
    Ok(unsafe { info.assume_init() })
}
/// Legacy lock and health receipts encode a saturating microsecond timestamp.
pub(crate) fn receipt_start(pid: i32) -> Option<u64> {
    #[cfg(target_os = "macos")]
    {
        let info = bsd_info(pid).ok()?;
        Some(
            info.pbi_start_tvsec
                .saturating_mul(1_000_000)
                .saturating_add(info.pbi_start_tvusec),
        )
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = pid;
        None
    }
}

#[cfg(target_os = "macos")]
pub fn process_owner_identity(pid: i32) -> Result<ProcessOwnerIdentity, EngineError> {
    if pid <= 0 {
        return Err(error("A positive kernel process identity is required"));
    }
    let info = bsd_info(pid).map_err(|errno| {
        if errno == Some(libc::ESRCH) {
            crate::perception::error(
                "session_owner_exited",
                "The exact kernel process has exited",
            )
        } else {
            error("Cannot establish the kernel process start identity")
        }
    })?;
    // SZOMB from public <sys/proc.h>. A zombie no longer owns executable work.
    if info.pbi_pid != pid as u32 {
        return Err(error("The kernel returned another process identity"));
    }
    if info.pbi_status == 5 {
        return Err(crate::perception::error(
            "session_owner_exited",
            "The kernel process is a settled zombie",
        ));
    }
    Ok(ProcessOwnerIdentity {
        pid,
        uid: info.pbi_uid,
        start_seconds: info.pbi_start_tvsec,
        start_microseconds: info.pbi_start_tvusec,
    })
}
#[cfg(not(target_os = "macos"))]
pub fn process_owner_identity(_: i32) -> Result<ProcessOwnerIdentity, EngineError> {
    Err(EngineError::UnsupportedPlatform)
}

#[cfg(target_os = "macos")]
pub(crate) fn socket_peer_owner(
    stream: &std::os::unix::net::UnixStream,
) -> Result<ProcessOwnerIdentity, EngineError> {
    let mut pid = 0_i32;
    let mut bytes = size_of::<i32>() as libc::socklen_t;
    let mut uid = 0_u32;
    let mut gid = 0_u32;
    // SAFETY: all pointers are live writable scalars; the kernel authenticates the
    // accepted Unix peer. No owner PID/UID is accepted from request JSON.
    if unsafe {
        libc::getsockopt(
            stream.as_raw_fd(),
            libc::SOL_LOCAL,
            libc::LOCAL_PEERPID,
            (&raw mut pid).cast(),
            &raw mut bytes,
        )
    } != 0
        || bytes != size_of::<i32>() as libc::socklen_t
        || unsafe { libc::getpeereid(stream.as_raw_fd(), &raw mut uid, &raw mut gid) } != 0
    {
        return Err(error("Cannot establish the accepted Unix peer identity"));
    }
    let owner = process_owner_identity(pid)?;
    // SAFETY: geteuid is a read-only scalar query.
    if uid != unsafe { libc::geteuid() } || owner.uid != uid {
        return Err(error("The engine peer is not the current user"));
    }
    Ok(owner)
}
#[cfg(not(target_os = "macos"))]
pub(crate) fn socket_peer_owner(
    _: &std::os::unix::net::UnixStream,
) -> Result<ProcessOwnerIdentity, EngineError> {
    Err(EngineError::UnsupportedPlatform)
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ProcessOwnerEvent {
    Exited,
    Executed,
    Cancelled,
}
pub struct ProcessOwnerWatch {
    queue: OwnedFd,
}
impl ProcessOwnerWatch {
    /// Attach to the exact current owner, revalidating start identity around kqueue
    /// registration so a recycled PID cannot inherit another generation's lease.
    #[cfg(target_os = "macos")]
    pub fn new(owner: &ProcessOwnerIdentity) -> Result<Self, EngineError> {
        if process_owner_identity(owner.pid)? != *owner {
            return Err(error(
                "The process owner identity changed before watch registration",
            ));
        }
        // SAFETY: kqueue returns a new owned descriptor or -1.
        let raw = unsafe { libc::kqueue() };
        if raw < 0 {
            return Err(error("Cannot create the process owner event queue"));
        }
        // SAFETY: raw is the unique successful kqueue descriptor.
        let queue = unsafe { OwnedFd::from_raw_fd(raw) };
        // SAFETY: all integer fields are valid public kevent values; udata is never read
        // as a pointer. EVFILT_USER is the explicit cancellation wakeup, not an idle timer.
        let events = [
            libc::kevent {
                ident: owner.pid as usize,
                filter: libc::EVFILT_PROC,
                flags: libc::EV_ADD | libc::EV_ENABLE | libc::EV_ONESHOT,
                fflags: libc::NOTE_EXIT | libc::NOTE_EXEC,
                data: 0,
                udata: std::ptr::null_mut(),
            },
            libc::kevent {
                ident: 1,
                filter: libc::EVFILT_USER,
                flags: libc::EV_ADD | libc::EV_CLEAR,
                fflags: 0,
                data: 0,
                udata: std::ptr::null_mut(),
            },
        ];
        if unsafe {
            libc::kevent(
                queue.as_raw_fd(),
                events.as_ptr(),
                events.len() as i32,
                std::ptr::null_mut(),
                0,
                std::ptr::null(),
            )
        } < 0
        {
            return Err(error("Cannot register the process owner exit event"));
        }
        if process_owner_identity(owner.pid)? != *owner {
            return Err(error(
                "The process owner exited or changed during watch registration",
            ));
        }
        Ok(Self { queue })
    }
    #[cfg(not(target_os = "macos"))]
    pub fn new(_: &ProcessOwnerIdentity) -> Result<Self, EngineError> {
        Err(EngineError::UnsupportedPlatform)
    }

    #[cfg(target_os = "macos")]
    pub fn wait(&self) -> Result<ProcessOwnerEvent, EngineError> {
        loop {
            let mut event = std::mem::MaybeUninit::<libc::kevent>::zeroed();
            // SAFETY: blocking event wait writes at most one live exact-size record.
            let count = unsafe {
                libc::kevent(
                    self.queue.as_raw_fd(),
                    std::ptr::null(),
                    0,
                    event.as_mut_ptr(),
                    1,
                    std::ptr::null(),
                )
            };
            if count < 0
                && std::io::Error::last_os_error().kind() == std::io::ErrorKind::Interrupted
            {
                continue;
            }
            if count != 1 {
                return Err(error("The process owner event wait failed"));
            }
            // SAFETY: kevent returned one initialized record above.
            let event = unsafe { event.assume_init() };
            if event.flags & libc::EV_ERROR != 0 {
                return Err(error("The kernel rejected the process owner event"));
            }
            return if event.filter == libc::EVFILT_USER {
                Ok(ProcessOwnerEvent::Cancelled)
            } else if event.fflags & libc::NOTE_EXIT != 0 {
                Ok(ProcessOwnerEvent::Exited)
            } else if event.fflags & libc::NOTE_EXEC != 0 {
                Ok(ProcessOwnerEvent::Executed)
            } else {
                Err(error("An unexpected process owner event was received"))
            };
        }
    }
    #[cfg(not(target_os = "macos"))]
    pub fn wait(&self) -> Result<ProcessOwnerEvent, EngineError> {
        Err(EngineError::UnsupportedPlatform)
    }

    #[cfg(target_os = "macos")]
    pub fn cancel(&self) {
        let event = libc::kevent {
            ident: 1,
            filter: libc::EVFILT_USER,
            flags: 0,
            fflags: libc::NOTE_TRIGGER,
            data: 0,
            udata: std::ptr::null_mut(),
        };
        // SAFETY: this triggers only our queue's registered cancellation event.
        loop {
            let result = unsafe {
                libc::kevent(
                    self.queue.as_raw_fd(),
                    &raw const event,
                    1,
                    std::ptr::null_mut(),
                    0,
                    std::ptr::null(),
                )
            };
            if result >= 0
                || std::io::Error::last_os_error().kind() != std::io::ErrorKind::Interrupted
            {
                break;
            }
        }
    }
    #[cfg(not(target_os = "macos"))]
    pub fn cancel(&self) {}
}
