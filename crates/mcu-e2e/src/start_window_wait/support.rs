//! Bounded subprocesses, ordered wire text, signing and the external input-lock holder.
use crate::guest;
use anyhow::{Context, Result, bail, ensure};
use serde_json::Value;
use std::{
    fmt, fs,
    io::{Read, Seek, SeekFrom},
    os::{fd::AsRawFd, unix::fs::OpenOptionsExt},
    path::Path,
    process::{Command, Stdio},
    thread,
    time::{Duration, Instant},
};

/// Several independent failures reported together.
#[derive(Debug)]
pub(super) struct Aggregate {
    message: &'static str,
    causes: Vec<String>,
}
impl Aggregate {
    pub fn of(message: &'static str, causes: Vec<String>) -> anyhow::Error {
        anyhow::Error::new(Self { message, causes })
    }
}
impl fmt::Display for Aggregate {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}: {}", self.message, self.causes.join("; "))
    }
}
impl std::error::Error for Aggregate {}

pub(super) const WAIT: Duration = Duration::from_millis(8_000);

/// Poll every 25 ms until `test` holds or `limit` passes. A failed read ends the wait.
pub(super) fn eventually<T>(
    label: &str,
    limit: Duration,
    mut read: impl FnMut() -> Result<T>,
    test: impl Fn(&T) -> bool,
) -> Result<T> {
    let deadline = Instant::now() + limit;
    let mut value = read()?;
    while !test(&value) && Instant::now() < deadline {
        thread::sleep(Duration::from_millis(25));
        value = read()?;
    }
    ensure!(test(&value), "{label}");
    Ok(value)
}

pub(super) fn now_iso() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

pub(super) fn uuid_v4() -> String {
    let mut b = [0u8; 16];
    // The kernel CSPRNG never fails or blocks on macOS.
    unsafe { libc::arc4random_buf(b.as_mut_ptr().cast(), b.len()) };
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    let hex: String = b.iter().map(|byte| format!("{byte:02x}")).collect();
    format!(
        "{}-{}-{}-{}-{}",
        &hex[..8],
        &hex[8..12],
        &hex[12..16],
        &hex[16..20],
        &hex[20..]
    )
}

/// A JSON object whose members keep the order given. Values are already JSON text.
pub(super) fn object(members: &[(&str, String)]) -> String {
    let body: Vec<String> = members
        .iter()
        .map(|(key, value)| format!("{}:{value}", Value::from(*key)))
        .collect();
    format!("{{{}}}", body.join(","))
}

pub(super) fn text(value: &str) -> String {
    Value::from(value).to_string()
}

/// A number written as the frozen client wrote it: no fraction when it is integral.
pub(super) fn number(value: f64) -> String {
    if value.fract() == 0.0 && value.abs() < 9.0e15 {
        format!("{}", value as i64)
    } else {
        Value::from(value).to_string()
    }
}

pub(super) struct Finished {
    pub success: bool,
    pub status: String,
    pub stdout: String,
    pub stderr: String,
}

/// Run to completion within `limit`, keeping at most `max_stdout` bytes of standard output.
/// Output goes to unlinked files, so a full pipe can never stall the child.
pub(super) fn bounded(command: &mut Command, limit: Duration, max_stdout: u64) -> Result<Finished> {
    let program = command.get_program().to_string_lossy().into_owned();
    let mut out = tempfile::tempfile()?;
    let mut err = tempfile::tempfile()?;
    let mut child = command
        .stdin(Stdio::null())
        .stdout(out.try_clone()?)
        .stderr(err.try_clone()?)
        .spawn()
        .with_context(|| format!("start {program}"))?;
    let deadline = Instant::now() + limit;
    let status = loop {
        if let Some(status) = child.try_wait()? {
            break status;
        }
        if Instant::now() >= deadline {
            // Only this directly spawned, still unreaped child is ever signalled.
            let _ = child.kill();
            let _ = child.wait();
            bail!("{program} exceeded {} ms", limit.as_millis());
        }
        thread::sleep(Duration::from_millis(10));
    };
    ensure!(
        out.metadata()?.len() <= max_stdout,
        "{program} wrote more than {max_stdout} bytes"
    );
    let read = |file: &mut fs::File| -> Result<String> {
        let mut bytes = Vec::new();
        file.seek(SeekFrom::Start(0))?;
        file.read_to_end(&mut bytes)?;
        Ok(String::from_utf8_lossy(&bytes).into_owned())
    };
    Ok(Finished {
        success: status.success(),
        status: status.to_string(),
        stdout: read(&mut out)?,
        stderr: read(&mut err)?,
    })
}

/// Like `bounded`, and a non-zero exit is an error carrying the program's own explanation.
pub(super) fn checked(command: &mut Command, limit: Duration, max_stdout: u64) -> Result<String> {
    let program = command.get_program().to_string_lossy().into_owned();
    let done = bounded(command, limit, max_stdout)?;
    ensure!(
        done.success,
        "{program}: {}: {}",
        done.status,
        done.stderr.trim()
    );
    Ok(done.stdout)
}

/// One Swift compile with AppKit, as the desktop lab builds its fixture and its probe.
pub(super) fn swiftc(root: &Path, sources: &[&Path], output: &Path) -> Result<()> {
    let mut compiler = Command::new("/usr/bin/xcrun");
    compiler
        .current_dir(root)
        .args(["swiftc", "-swift-version", "5", "-framework", "AppKit"])
        .args(sources)
        .arg("-o")
        .arg(output);
    checked(&mut compiler, Duration::from_secs(60), 1 << 20).map(drop)
}

/// Ad-hoc signing is the guest exception. Recheck the hypervisor before every signature.
pub(super) fn sign_for_tests(path: &Path) -> Result<()> {
    guest::require_vm("fixture signing")?;
    let limit = Duration::from_secs(60);
    checked(
        Command::new("/usr/bin/codesign")
            .args(["--force", "--sign", "-", "--timestamp=none"])
            .arg(path),
        limit,
        1 << 20,
    )?;
    checked(
        Command::new("/usr/bin/codesign")
            .args(["--verify", "--strict"])
            .arg(path),
        limit,
        1 << 20,
    )?;
    Ok(())
}

/// Holds the engine's per-user input lock from outside the engine, as another actor would.
/// The engine opens the same file itself, so its own non-blocking attempt contends with this
/// descriptor. Dropping the holder releases the lock on every path.
pub(super) struct InputHold(Option<fs::File>);
impl InputHold {
    pub fn acquire() -> Result<Self> {
        let path = format!(
            "/private/tmp/macos-computer-use-rust-action-{}.lock",
            unsafe { libc::getuid() }
        );
        let file = fs::OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW)
            .open(&path)
            .with_context(|| format!("open {path}"))?;
        ensure!(
            unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } == 0,
            "external input lock held: {}",
            std::io::Error::last_os_error()
        );
        Ok(Self(Some(file)))
    }

    /// Release by closing the descriptor, exactly once.
    pub fn release(&mut self) -> Result<()> {
        let file = self.0.take().context("input lock was already released")?;
        ensure!(
            unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_UN) } == 0,
            "input lock released: {}",
            std::io::Error::last_os_error()
        );
        Ok(())
    }
}
