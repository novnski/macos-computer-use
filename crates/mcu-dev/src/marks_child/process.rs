//! Process ancestry, identity and signals for the bounded marks child.
use std::{
    collections::HashMap,
    io,
    mem::{MaybeUninit, size_of},
    os::fd::{AsRawFd, FromRawFd, OwnedFd},
    process::Command,
    ptr,
    time::Instant,
};

/// A descendant as it was when the tree was recorded. The birth time guards against a
/// recycled PID receiving a later signal.
pub(super) struct Process {
    pid: i32,
    started: (u64, u64),
}
struct Row {
    pid: i32,
    parent: i32,
    started: (u64, u64),
}
type Visit = extern "C" fn(*mut libc::c_void, i32, i32, u64, u64);
unsafe extern "C" {
    fn mcu_process_snapshot(context: *mut libc::c_void, visit: Visit) -> i32;
}
extern "C" fn record(rows: *mut libc::c_void, pid: i32, parent: i32, sec: u64, usec: u64) {
    // The synchronous visitor receives the unique list borrowed by `table`.
    let rows = unsafe { &mut *rows.cast::<Vec<Row>>() };
    rows.push(Row {
        pid,
        parent,
        started: (sec, usec),
    });
}
fn table() -> io::Result<Vec<Row>> {
    let mut rows = Vec::new();
    match unsafe { mcu_process_snapshot((&mut rows as *mut Vec<Row>).cast(), record) } {
        0 => Ok(rows),
        error => Err(io::Error::from_raw_os_error(error)),
    }
}

/// Every PID in the kernel table, sorted, as `ps -ax` lists them.
pub(super) fn pids() -> io::Result<Vec<i32>> {
    let mut pids: Vec<_> = table()?.into_iter().map(|row| row.pid).collect();
    pids.sort_unstable();
    pids.dedup();
    Ok(pids)
}

/// Everything below `root` by parentage, including processes that opened another session.
pub(super) fn descendants(root: i32) -> Vec<Process> {
    let rows = table().unwrap_or_else(|error| {
        eprintln!("marks child process table: {error}");
        Vec::new()
    });
    let mut children = HashMap::<i32, Vec<Process>>::new();
    for row in rows.into_iter().filter(|row| row.pid > 1) {
        children.entry(row.parent).or_default().push(Process {
            pid: row.pid,
            started: row.started,
        });
    }
    let mut pending = children.remove(&root).unwrap_or_default();
    let mut found = Vec::new();
    while let Some(process) = pending.pop() {
        pending.extend(children.remove(&process.pid).unwrap_or_default());
        found.push(process);
    }
    found
}

fn started(pid: i32) -> Option<(u64, u64)> {
    let mut info = MaybeUninit::<libc::proc_bsdinfo>::zeroed();
    let len = size_of::<libc::proc_bsdinfo>() as i32;
    // The kernel initializes the entire buffer on a successful full-size query.
    (unsafe {
        libc::proc_pidinfo(
            pid,
            libc::PROC_PIDTBSDINFO,
            0,
            info.as_mut_ptr().cast(),
            len,
        )
    } == len)
        .then(|| unsafe { info.assume_init() })
        .map(|info| (info.pbi_start_tvsec, info.pbi_start_tvusec))
}

/// Signal the child's own process group, then each recorded descendant that is still the
/// process it was. `group` is the detached shell, which leads a session of its own.
pub(super) fn signal_tree(group: i32, tree: &[Process], signal: i32) {
    if group > 1 {
        unsafe { libc::kill(-group, signal) };
    }
    for process in tree {
        if started(process.pid) == Some(process.started) {
            unsafe { libc::kill(process.pid, signal) };
        }
    }
}

/// The command line `ps` reports, which is what the fixture receipts are matched against.
fn command(pid: i32) -> Option<String> {
    let output = Command::new("/bin/ps")
        .args(["-ww", "-p", &pid.to_string(), "-o", "command="])
        .output()
        .ok()?;
    output
        .status
        .success()
        .then(|| String::from_utf8_lossy(&output.stdout).trim().to_owned())
}

/// True while `pid` runs exactly `executable` and, when given, carries `state` as one of
/// its arguments.
pub(super) fn verified(pid: i32, executable: &str, state: Option<&str>) -> bool {
    let Some(command) = command(pid) else {
        return false;
    };
    (command == executable || command.starts_with(&format!("{executable} ")))
        && state.is_none_or(|state| {
            command.ends_with(&format!(" {state}")) || command.contains(&format!(" {state} "))
        })
}

/// One kernel wait for child exit, interruption and the next deadline.
pub(super) struct Events(OwnedFd);
extern "C" fn wake(_: libc::c_int) {}
impl Events {
    pub fn new() -> io::Result<Self> {
        let fd = unsafe { libc::kqueue() };
        if fd < 0 {
            return Err(io::Error::last_os_error());
        }
        // A caught (not ignored) disposition resets on exec, so the child gets its normal signals.
        let queue = Self(unsafe { OwnedFd::from_raw_fd(fd) });
        for signal in [libc::SIGCHLD, libc::SIGTERM, libc::SIGINT, libc::SIGHUP] {
            if unsafe { libc::signal(signal, wake as *const () as libc::sighandler_t) }
                == libc::SIG_ERR
            {
                return Err(io::Error::last_os_error());
            }
            let change = libc::kevent {
                ident: signal as usize,
                filter: libc::EVFILT_SIGNAL,
                flags: libc::EV_ADD,
                fflags: 0,
                data: 0,
                udata: ptr::null_mut(),
            };
            if unsafe { libc::kevent(fd, &change, 1, ptr::null_mut(), 0, ptr::null()) } < 0 {
                return Err(io::Error::last_os_error());
            }
        }
        Ok(queue)
    }

    /// The next signal, or `None` once `end` has passed.
    pub fn next(&self, end: Option<Instant>) -> io::Result<Option<i32>> {
        loop {
            let left = end.map(|end| end.saturating_duration_since(Instant::now()));
            if left.is_some_and(|left| left.is_zero()) {
                return Ok(None);
            }
            let timeout = left.map(|left| libc::timespec {
                tv_sec: left.as_secs() as _,
                tv_nsec: left.subsec_nanos() as _,
            });
            let mut event = MaybeUninit::<libc::kevent>::uninit();
            let n = unsafe {
                libc::kevent(
                    self.0.as_raw_fd(),
                    ptr::null(),
                    0,
                    event.as_mut_ptr(),
                    1,
                    timeout.as_ref().map_or(ptr::null(), ptr::from_ref),
                )
            };
            if n == 0 {
                return Ok(None);
            }
            if n > 0 {
                return Ok(Some(unsafe { event.assume_init() }.ident as i32));
            }
            let error = io::Error::last_os_error();
            if error.kind() != io::ErrorKind::Interrupted {
                return Err(error);
            }
        }
    }
}
