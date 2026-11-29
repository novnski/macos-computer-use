//! The VM coordinator cancels its immediate child. Relay cancellation to the owned build group.
use anyhow::{Context, Result, ensure};
use std::{
    io::{self, Read},
    os::fd::AsRawFd,
    os::unix::process::{CommandExt, ExitStatusExt},
    process::{Child, Command, ExitStatus, Stdio},
    sync::atomic::{AtomicI32, Ordering::SeqCst},
    thread,
    time::{Duration, Instant},
};

static INTERRUPTED: AtomicI32 = AtomicI32::new(0);
static GROUP: AtomicI32 = AtomicI32::new(0);

extern "C" fn interrupt(signal: i32) {
    let group = GROUP.load(SeqCst);
    // kill and alarm are async-signal-safe. This command owns the signal handlers
    // and creates a distinct process group for each sequential build stage.
    if signal == libc::SIGALRM {
        if group != 0 && INTERRUPTED.load(SeqCst) != 0 {
            unsafe {
                libc::kill(-group, libc::SIGKILL);
            }
        }
    } else {
        INTERRUPTED.store(signal, SeqCst);
        if group != 0 {
            unsafe {
                // The Cargo guard forwards TERM/INT into its separate compiler session.
                // Preserve a caller's HUP exit status while using the guard's shutdown path.
                let forward = if signal == libc::SIGHUP {
                    libc::SIGTERM
                } else {
                    signal
                };
                libc::kill(-group, forward);
                libc::alarm(10);
            }
        }
    }
}

pub fn cancellation() -> Option<i32> {
    let signal = INTERRUPTED.load(SeqCst);
    (signal != 0).then_some(128 + signal)
}

pub fn install_signals() -> Result<()> {
    for signal in [libc::SIGHUP, libc::SIGINT, libc::SIGTERM, libc::SIGALRM] {
        if unsafe { libc::signal(signal, interrupt as *const () as libc::sighandler_t) }
            == libc::SIG_ERR
        {
            return Err(io::Error::last_os_error().into());
        }
    }
    Ok(())
}

#[derive(Default)]
pub(crate) struct Output {
    pub code: i32,
    pub stdout: Vec<u8>,
    pub stderr: Vec<u8>,
    pub exceeded: bool,
}
const MAX_STREAM: usize = 1024 * 1024;

fn nonblocking(pipe: &impl AsRawFd) -> io::Result<()> {
    let fd = pipe.as_raw_fd();
    let flags = unsafe { libc::fcntl(fd, libc::F_GETFL) };
    if flags < 0 || unsafe { libc::fcntl(fd, libc::F_SETFL, flags | libc::O_NONBLOCK) } < 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}
fn drain(pipe: &mut impl Read, bytes: &mut Vec<u8>, limit: usize) -> io::Result<bool> {
    let mut buf = [0; 8192];
    loop {
        let room = buf.len().min(limit + 1 - bytes.len());
        if room == 0 {
            return Ok(false);
        }
        match pipe.read(&mut buf[..room]) {
            Ok(0) => return Ok(true),
            Ok(n) => bytes.extend_from_slice(&buf[..n]),
            Err(e) if e.kind() == io::ErrorKind::WouldBlock => return Ok(false),
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(e),
        }
    }
}

fn read_pipes(
    child: &mut Child,
    out: &mut Output,
    timeout: Option<Duration>,
    program: &std::ffi::OsStr,
    independent: bool,
) -> Result<ExitStatus> {
    // The VM coordinator accepts Git inventories up to 32 MiB. Build probes
    // retain their existing one-MiB per-stream bound.
    let limit = if independent {
        32 * 1024 * 1024
    } else {
        MAX_STREAM
    };
    let group = child.id() as i32;
    let mut stdout = child.stdout.take();
    let mut stderr = child.stderr.take().context("missing command stderr")?;
    if let Some(pipe) = &stdout {
        nonblocking(pipe)?;
    }
    nonblocking(&stderr)?;
    let start = Instant::now();
    loop {
        let done_out = match &mut stdout {
            Some(pipe) => drain(pipe, &mut out.stdout, limit)?,
            None => true,
        };
        let done_err = drain(&mut stderr, &mut out.stderr, limit)?;
        out.exceeded = out.stdout.len() > limit || out.stderr.len() > limit;
        if out.exceeded || (independent && cancellation().is_some()) {
            unsafe {
                libc::kill(-group, libc::SIGKILL);
            }
            return Ok(child.wait()?);
        }
        if let Some(status) = child.try_wait()?
            && ((done_out && done_err) || cancellation().is_some())
        {
            return Ok(status);
        }
        if timeout.is_some_and(|limit| start.elapsed() >= limit) {
            anyhow::bail!(
                "{} {} timed out",
                program.to_string_lossy(),
                if independent {
                    "read"
                } else if stdout.is_some() {
                    "version probe"
                } else {
                    "compilation"
                }
            );
        }
        thread::sleep(Duration::from_millis(5));
    }
}

/// Bounded parallel status readers own separate process groups. Each polls the
/// cancellation flag, leaving the sequential build supervisor's group slot alone.
pub(super) fn capture_readonly(command: &mut Command, timeout: Duration) -> Result<Output> {
    let mut out = Output::default();
    ensure!(cancellation().is_none(), "VM storage read interrupted");
    let mut child = command
        .process_group(0)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .with_context(|| format!("start {}", command.get_program().to_string_lossy()))?;
    let status = read_pipes(
        &mut child,
        &mut out,
        Some(timeout),
        command.get_program(),
        true,
    );
    if status.is_err() {
        unsafe {
            libc::kill(-(child.id() as i32), libc::SIGKILL);
        }
        let _ = child.wait();
    }
    let status = status?;
    ensure!(cancellation().is_none(), "VM storage read interrupted");
    ensure!(
        !out.exceeded,
        "VM storage command output exceeded its bound"
    );
    out.code = status
        .code()
        .unwrap_or_else(|| 128 + status.signal().unwrap_or(0));
    Ok(out)
}
pub fn run(command: &mut Command) -> Result<i32> {
    Ok(supervise(command, false, None)?.code)
}
pub(super) fn capture(command: &mut Command, timeout: Option<Duration>) -> Result<Output> {
    command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    supervise(command, true, timeout)
}
pub(super) fn capture_stderr(command: &mut Command, timeout: Duration) -> Result<Output> {
    command
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped());
    supervise(command, true, Some(timeout))
}
fn supervise(command: &mut Command, capture: bool, timeout: Option<Duration>) -> Result<Output> {
    let mut out = Output::default();
    if let Some(code) = cancellation() {
        out.code = code;
        return Ok(out);
    }
    let mut child = command
        .process_group(0)
        .spawn()
        .with_context(|| format!("start {}", command.get_program().to_string_lossy()))?;
    let group = child.id() as i32;
    GROUP.store(group, SeqCst);
    let signal = INTERRUPTED.load(SeqCst);
    if signal != 0 {
        interrupt(signal);
    }
    let status = if capture {
        read_pipes(&mut child, &mut out, timeout, command.get_program(), false)
    } else {
        child.wait().map_err(Into::into)
    };
    if status.is_err() {
        unsafe {
            libc::kill(-group, libc::SIGKILL);
        }
        let _ = child.wait();
    }
    let signal = INTERRUPTED.load(SeqCst);
    if signal != 0 {
        let deadline = Instant::now() + Duration::from_secs(15);
        while unsafe { libc::kill(-group, 0) } == 0 && Instant::now() < deadline {
            thread::sleep(Duration::from_millis(50));
        }
    }
    GROUP.store(0, SeqCst);
    unsafe {
        libc::alarm(0);
    }
    ensure!(
        signal == 0 || unsafe { libc::kill(-group, 0) } != 0,
        "cancelled build group {group} did not stop"
    );
    let status = status?;
    out.code = if signal != 0 {
        128 + signal
    } else if out.exceeded {
        1
    } else {
        status
            .code()
            .unwrap_or_else(|| 128 + status.signal().unwrap_or(0))
    };
    Ok(out)
}
