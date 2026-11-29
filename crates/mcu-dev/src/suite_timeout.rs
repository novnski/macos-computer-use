//! Guest suite supervision. One kernel wait covers child exit, interruption and the deadline.
use anyhow::{Context, Result, ensure};
use serde_json::json;
use std::{
    collections::HashMap,
    env, io,
    mem::{MaybeUninit, size_of},
    os::fd::{AsRawFd, FromRawFd, OwnedFd},
    os::unix::process::{CommandExt, ExitStatusExt},
    process::Command,
    ptr,
    time::{Duration, Instant},
};

const CEILING: u64 = 4 * 3600;
const OVERRIDE: &str = "MCU_VM_SUITE_TIMEOUT_SECONDS";
const GRACE: Duration = Duration::from_secs(5);

fn seconds(raw: &str) -> Option<u64> {
    // The original CLI used Number() and required a positive, bounded integer.
    let s = raw.trim_matches(|c: char| c == '\u{feff}' || c.is_whitespace() && c != '\u{85}');
    let base = match s.as_bytes().get(..2) {
        Some(b"0x" | b"0X") => Some(16),
        Some(b"0o" | b"0O") => Some(8),
        Some(b"0b" | b"0B") => Some(2),
        _ => None,
    };
    let n = match base {
        Some(b) => {
            let digits = &s[2..];
            if digits.is_empty() || !digits.chars().all(|c| c.is_digit(b)) {
                return None;
            }
            u64::from_str_radix(digits, b).ok()? as f64
        }
        None => s.parse::<f64>().ok()?,
    };
    (n.fract() == 0.0 && (1.0..=CEILING as f64).contains(&n)).then_some(n as u64)
}

pub(super) fn limits() -> Result<()> {
    let value = env::var_os(OVERRIDE)
        .map(|s| {
            s.to_str()
                .and_then(seconds)
                .with_context(|| format!("invalid {OVERRIDE}: must be 1..{CEILING}"))
        })
        .transpose()?;
    println!(
        "{}",
        json!({"ordinary":value.unwrap_or(1200),"explicit":value.unwrap_or(10800)})
    );
    Ok(())
}

struct Process {
    pid: i32,
    started: (u64, u64),
}

fn info(pid: i32) -> Option<libc::proc_bsdinfo> {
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
}
fn descendants(root: i32) -> Vec<Process> {
    let Ok(table) = Command::new("/bin/ps")
        .args(["-axo", "pid=,ppid="])
        .output()
    else {
        return Vec::new();
    };
    let mut children: HashMap<i32, Vec<i32>> = HashMap::new();
    for row in table.stdout.split(|b| *b == b'\n') {
        let mut cols = row
            .split(u8::is_ascii_whitespace)
            .filter(|s| !s.is_empty())
            .filter_map(|s| std::str::from_utf8(s).ok()?.parse::<i32>().ok());
        if let (Some(pid), Some(ppid)) = (cols.next(), cols.next())
            && pid > 1
        {
            children.entry(ppid).or_default().push(pid);
        }
    }
    let mut found = Vec::new();
    let mut pending = children
        .remove(&root)
        .unwrap_or_default()
        .into_iter()
        .map(|p| (root, p))
        .collect::<Vec<_>>();
    while let Some((parent, pid)) = pending.pop() {
        if let Some(i) = info(pid)
            && i.pbi_ppid == parent as u32
        {
            found.push(Process {
                pid,
                started: (i.pbi_start_tvsec, i.pbi_start_tvusec),
            });
            pending.extend(
                children
                    .remove(&pid)
                    .unwrap_or_default()
                    .into_iter()
                    .map(|p| (pid, p)),
            );
        }
    }
    found
}
pub(super) fn list(pid: &str) -> Result<()> {
    let pid = pid.parse::<i32>()?;
    ensure!(pid > 0, "expected a positive process ID");
    println!(
        "{}",
        serde_json::to_string(&descendants(pid).iter().map(|p| p.pid).collect::<Vec<_>>())?
    );
    Ok(())
}
fn signal_tree(group: i32, tree: &[Process], sig: i32) {
    // The detached shell owns this process group. Descendants may open a different session.
    unsafe { libc::kill(-group, sig) };
    for p in tree {
        if info(p.pid).is_some_and(|i| (i.pbi_start_tvsec, i.pbi_start_tvusec) == p.started) {
            unsafe { libc::kill(p.pid, sig) };
        }
    }
}

struct Events(OwnedFd);
extern "C" fn wake(_: libc::c_int) {}
impl Events {
    fn new() -> io::Result<Self> {
        let fd = unsafe { libc::kqueue() };
        if fd < 0 {
            return Err(io::Error::last_os_error());
        }
        // A caught (not ignored) disposition resets on exec, so the suite gets its normal signals.
        let queue = Self(unsafe { OwnedFd::from_raw_fd(fd) });
        for sig in [libc::SIGCHLD, libc::SIGTERM, libc::SIGINT, libc::SIGHUP] {
            if unsafe { libc::signal(sig, wake as *const () as libc::sighandler_t) }
                == libc::SIG_ERR
            {
                return Err(io::Error::last_os_error());
            }
            let change = libc::kevent {
                ident: sig as usize,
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
    fn next(&self, end: Instant) -> io::Result<Option<i32>> {
        loop {
            let left = end.saturating_duration_since(Instant::now());
            if left.is_zero() {
                return Ok(None);
            }
            let timeout = libc::timespec {
                tv_sec: left.as_secs() as _,
                tv_nsec: left.subsec_nanos() as _,
            };
            let mut event = MaybeUninit::<libc::kevent>::uninit();
            let n = unsafe {
                libc::kevent(
                    self.0.as_raw_fd(),
                    ptr::null(),
                    0,
                    event.as_mut_ptr(),
                    1,
                    &timeout,
                )
            };
            if n == 0 {
                return Ok(None);
            }
            if n > 0 {
                return Ok(Some(unsafe { event.assume_init() }.ident as i32));
            }
            let e = io::Error::last_os_error();
            if e.kind() != io::ErrorKind::Interrupted {
                return Err(e);
            }
        }
    }
}

pub(super) fn run(args: &[String]) -> Result<i32> {
    let usage = || {
        eprintln!("guest-only: mcu-dev suite-timeout <seconds> <suite> '<shell command>'");
        Ok(64)
    };
    let [limit, name, command] = args else {
        return usage();
    };
    let Some(limit) = seconds(limit) else {
        return usage();
    };
    if env::var_os("MACOS_COMPUTER_USE_E2E_VM").as_deref() != Some("1".as_ref())
        || name.is_empty()
        || command.is_empty()
    {
        return usage();
    }
    let events = Events::new()?;
    let mut shell = Command::new("/bin/zsh");
    shell.args(["-c", command]);
    // Match detached spawn: the child is a fresh session and process-group leader.
    unsafe {
        shell.pre_exec(|| {
            if libc::setsid() < 0 {
                Err(io::Error::last_os_error())
            } else {
                Ok(())
            }
        });
    }
    let mut child = shell.spawn()?;
    let pid = child.id() as i32;
    let deadline = Instant::now() + Duration::from_secs(limit);
    let mut stop = None;
    let mut timed_out = false;
    let mut tree = Vec::new();
    let result = (|| -> Result<_> {
        loop {
            if let Some(status) = child.try_wait()? {
                return Ok(status);
            }
            let next = stop.unwrap_or(deadline);
            match events.next(next)? {
                Some(libc::SIGCHLD) => continue,
                Some(sig) => {
                    if !timed_out {
                        tree = descendants(pid);
                    }
                    signal_tree(pid, &tree, sig);
                }
                None if stop.is_some_and(|when| when <= Instant::now()) => {
                    signal_tree(pid, &tree, libc::SIGKILL);
                    return Ok(child.wait()?);
                }
                None => {
                    timed_out = true;
                    tree = descendants(pid);
                    signal_tree(pid, &tree, libc::SIGTERM);
                    stop = Some(Instant::now() + GRACE);
                }
            }
        }
    })();
    if stop.is_some() || result.is_err() {
        signal_tree(pid, &tree, libc::SIGKILL);
    }
    if result.is_err() {
        let _ = child.wait();
    }
    let status = result?;
    if timed_out {
        #[derive(serde::Serialize)]
        #[serde(rename_all = "camelCase")]
        struct Failure<'a> {
            outcome: &'static str,
            failure: String,
            suite_timeout: Timeout<'a>,
        }
        #[derive(serde::Serialize)]
        struct Timeout<'a> {
            suite: &'a str,
            seconds: u64,
        }
        let failure = Failure {
            outcome: "failed",
            failure: format!(
                "suite_timeout: {name} did not exit within {limit}s; its process group was ended"
            ),
            suite_timeout: Timeout {
                suite: name,
                seconds: limit,
            },
        };
        println!("{}", serde_json::to_string(&failure)?);
        return Ok(124);
    }
    status
        .code()
        .or_else(|| status.signal().map(|s| 128 + s))
        .context("suite has no exit status")
}
