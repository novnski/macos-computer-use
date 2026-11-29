//! Process, identity and signing primitives private to the engine lifecycle runner.
use crate::guest;
use anyhow::{Context, Result, bail, ensure};
use regex::Regex;
use serde_json::{Value, json};
use std::{
    ffi::{c_int, c_void},
    fmt, fs,
    io::{Read, Seek, SeekFrom},
    path::Path,
    process::{Command, ExitStatus, Stdio},
    thread,
    time::{Duration, Instant},
};

/// Several independent failures reported together, with each cause kept for the receipt.
#[derive(Debug)]
pub(super) struct Aggregate {
    pub message: &'static str,
    pub causes: Vec<String>,
}
impl Aggregate {
    pub fn of(message: &'static str, causes: &[&anyhow::Error]) -> anyhow::Error {
        anyhow::Error::new(Self {
            message,
            causes: causes.iter().map(|e| format!("{e:#}")).collect(),
        })
    }
}
impl fmt::Display for Aggregate {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}: {}", self.message, self.causes.join("; "))
    }
}
impl std::error::Error for Aggregate {}

/// Poll every 25 ms for at most 8 s. A failed read ends the wait immediately.
pub(super) fn eventually<T>(
    label: &str,
    mut read: impl FnMut() -> Result<T>,
    test: impl Fn(&T) -> bool,
) -> Result<T> {
    let deadline = Instant::now() + Duration::from_millis(8_000);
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

#[repr(C)]
struct Sha256State {
    count: [u32; 2],
    hash: [u32; 8],
    wbuf: [u32; 16],
}
// CommonCrypto ships in libSystem. It is independent of the digest code inside the product.
unsafe extern "C" {
    fn CC_SHA256_Init(state: *mut Sha256State) -> c_int;
    fn CC_SHA256_Update(state: *mut Sha256State, data: *const c_void, len: u32) -> c_int;
    fn CC_SHA256_Final(digest: *mut u8, state: *mut Sha256State) -> c_int;
}

/// SHA-256 of the bytes streamed from `path`.
pub(super) fn sha256_file(path: &Path) -> Result<String> {
    let mut file = fs::File::open(path).with_context(|| format!("open {}", path.display()))?;
    let mut state = Sha256State {
        count: [0; 2],
        hash: [0; 8],
        wbuf: [0; 16],
    };
    ensure!(
        unsafe { CC_SHA256_Init(&mut state) } == 1,
        "SHA-256 unavailable"
    );
    let mut chunk = vec![0u8; 65_536];
    loop {
        let read = file.read(&mut chunk)?;
        if read == 0 {
            break;
        }
        ensure!(
            unsafe { CC_SHA256_Update(&mut state, chunk.as_ptr().cast(), read as u32) } == 1,
            "SHA-256 update failed"
        );
    }
    let mut digest = [0u8; 32];
    ensure!(
        unsafe { CC_SHA256_Final(digest.as_mut_ptr(), &mut state) } == 1,
        "SHA-256 finalization failed"
    );
    Ok(digest.iter().map(|byte| format!("{byte:02x}")).collect())
}

pub(super) struct Finished {
    pub status: ExitStatus,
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
    let text = |file: &mut fs::File| -> Result<String> {
        let mut bytes = Vec::new();
        file.seek(SeekFrom::Start(0))?;
        file.read_to_end(&mut bytes)?;
        Ok(String::from_utf8_lossy(&bytes).into_owned())
    };
    Ok(Finished {
        status,
        stdout: text(&mut out)?,
        stderr: text(&mut err)?,
    })
}

/// Like `bounded`, and a non-zero exit is an error carrying the program's own explanation.
pub(super) fn checked(command: &mut Command, limit: Duration) -> Result<String> {
    let program = command.get_program().to_string_lossy().into_owned();
    let done = bounded(command, limit, 1 << 20)?;
    ensure!(
        done.status.success(),
        "{program}: {}: {}",
        done.status,
        done.stderr.trim()
    );
    Ok(done.stdout)
}

const COMPILE: Duration = Duration::from_secs(300);

pub(super) fn swiftc(
    root: &Path,
    args: &[&str],
    output: &Path,
    limit: Option<Duration>,
) -> Result<()> {
    let mut compiler = Command::new("/usr/bin/xcrun");
    compiler
        .current_dir(root)
        .arg("swiftc")
        .args(args)
        .arg("-o")
        .arg(output);
    checked(&mut compiler, limit.unwrap_or(COMPILE)).map(drop)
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
    )?;
    checked(
        Command::new("/usr/bin/codesign")
            .args(["--verify", "--strict"])
            .arg(path),
        limit,
    )?;
    Ok(())
}

/// The frontmost app as LaunchServices reports it, without touching any app.
pub(super) fn frontmost_app() -> Result<Value> {
    let limit = Duration::from_secs(10);
    let front = checked(Command::new("/usr/bin/lsappinfo").arg("front"), limit)?;
    let asn = Regex::new(r"(?i)^ASN:0x([0-9a-f]+)-([0-9a-f]+):$")?
        .replace(front.trim(), "ASN:0x${1}-0x${2}:")
        .into_owned();
    let field = |name: &str| {
        checked(
            Command::new("/usr/bin/lsappinfo").args(["info", "-only", name, &asn]),
            limit,
        )
    };
    let bundle = field("bundleid")?;
    let pid = field("pid")?;
    let bundle_id = Regex::new(r#"(?:bundleID|"CFBundleIdentifier")\s*=\s*"([^"]*)""#)?
        .captures(&bundle)
        .map(|found| found[1].to_owned())
        .unwrap_or_default();
    let pid = Regex::new(r#""?pid"?\s*=\s*(\d+)"#)?
        .captures(&pid)
        .and_then(|found| found[1].parse::<u64>().ok())
        .unwrap_or(0);
    Ok(json!({"bundleId": bundle_id, "pid": pid}))
}
