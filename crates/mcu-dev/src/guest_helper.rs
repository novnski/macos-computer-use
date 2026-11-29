//! Guest-only compiler cache for the VM's small, independently executable Swift helpers.
use crate::{build_process, preparation_inputs::file_hash};
use anyhow::{Context, Result, bail, ensure};
use serde::Serialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    env, fs,
    io::{self, Write},
    os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt},
    path::{Path, PathBuf},
    process::Command,
    time::{Duration, Instant},
};

const MAX_BINARY: u64 = 128 * 1024 * 1024;

struct Writer {
    path: PathBuf,
    inode: (u64, u64),
    // Serialize stale-owner recovery between native callers without adding a cache file.
    _directory: fs::File,
}
impl Writer {
    fn acquire(dir: &Path) -> Result<Self> {
        let directory = fs::File::open(dir)?;
        match directory.try_lock() {
            Ok(()) => {}
            Err(fs::TryLockError::WouldBlock) => bail!("Helper compiler owner is active"),
            Err(fs::TryLockError::Error(e)) => return Err(e.into()),
        }
        let path = dir.join("lock");
        match fs::create_dir(&path) {
            Ok(()) => {}
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => {
                ensure!(
                    fs::symlink_metadata(&path)?.is_dir(),
                    "Redirected helper lock refused"
                );
                let owner: Value = serde_json::from_slice(&fs::read(path.join("owner.json"))?)?;
                let pid = owner["pid"]
                    .as_i64()
                    .and_then(|n| i32::try_from(n).ok())
                    .filter(|n| *n > 0)
                    .context("Invalid helper cache owner")?;
                let alive = unsafe { libc::kill(pid, 0) } == 0
                    || io::Error::last_os_error().raw_os_error() != Some(libc::ESRCH);
                ensure!(!alive, "Helper compiler owner is active");
                fs::remove_dir_all(&path)?;
                fs::create_dir(&path)?;
            }
            Err(e) => return Err(e.into()),
        }
        let meta = fs::symlink_metadata(&path)?;
        let lock = Self {
            path,
            inode: (meta.dev(), meta.ino()),
            _directory: directory,
        };
        fs::write(
            lock.path.join("owner.json"),
            serde_json::to_vec(&json!({"pid":std::process::id()}))?,
        )?;
        Ok(lock)
    }
}
impl Drop for Writer {
    fn drop(&mut self) {
        if fs::symlink_metadata(&self.path)
            .is_ok_and(|m| m.is_dir() && (m.dev(), m.ino()) == self.inode)
        {
            let _ = fs::remove_dir_all(&self.path);
        }
    }
}
fn store(path: &Path, bytes: &[u8]) -> Result<()> {
    let parent = path.parent().context("missing cache directory")?;
    let mut file = tempfile::Builder::new()
        .permissions(fs::Permissions::from_mode(0o666))
        .tempfile_in(parent)?;
    file.write_all(bytes)?;
    file.persist(path)?;
    Ok(())
}
fn binary_hash(path: &Path) -> Result<String> {
    let meta = fs::symlink_metadata(path)?;
    ensure!(
        meta.is_file() && meta.len() <= MAX_BINARY,
        "Invalid or oversized helper cache entry (128 MiB limit)"
    );
    Ok(file_hash(path, false)?.0)
}
fn checked(output: build_process::Output) -> Result<Vec<u8>> {
    ensure!(
        output.code == 0 && !output.exceeded,
        "Swift helper compiler failed (exit {}): {}",
        output.code,
        String::from_utf8_lossy(&output.stderr)
    );
    Ok(output.stdout)
}
#[derive(Serialize)]
struct Toolchain<'a> {
    arch: &'a str,
    flags: [&'a str; 5],
}
pub(super) fn run(args: &[String]) -> Result<()> {
    ensure!(
        env::var("MACOS_COMPUTER_USE_E2E_VM").as_deref() == Ok("1") && {
            let result = Command::new("/usr/sbin/sysctl")
                .args(["-n", "kern.hv_vmm_present"])
                .output()?;
            result.status.success() && result.stdout.trim_ascii() == b"1"
        },
        "Swift VM helper is guest-only"
    );
    let [role, source, events] = args else {
        bail!(
            "usage: mcu-dev guest-helper <approve|display|grants|probe> <source.swift> <events.jsonl>"
        )
    };
    ensure!(
        matches!(role.as_str(), "approve" | "display" | "grants" | "probe")
            && !source.is_empty()
            && !events.is_empty(),
        "invalid guest-helper role, source or events path"
    );
    let home = env::home_dir().context("missing guest home")?;
    let dir = std::path::absolute(
        home.join("Library/Caches/macos-computer-use/vm-helpers")
            .join(role),
    )?;
    let parent = dir
        .ancestors()
        .find(|p| p.exists())
        .context("missing helper cache parent")?;
    ensure!(
        parent.canonicalize()? == parent,
        "Redirected helper cache refused"
    );
    fs::create_dir_all(&dir)?;
    ensure!(
        dir.canonicalize()? == dir,
        "Redirected helper cache refused"
    );
    build_process::install_signals()?;
    let _writer = Writer::acquire(&dir)?;
    let start = Instant::now();
    let input = fs::read(source)?;
    let compiler = checked(build_process::capture(
        Command::new("xcrun").args(["swiftc", "--version"]),
        None,
    )?)?;
    let sdk_output = checked(build_process::capture(
        Command::new("xcrun").arg("--show-sdk-path"),
        None,
    )?)?;
    let sdk = std::str::from_utf8(&sdk_output)?.trim();
    let (arch, target) = match env::consts::ARCH {
        "aarch64" => ("arm64", "arm64-apple-macos14.2"),
        "x86_64" => ("x64", "x86_64-apple-macos14.2"),
        other => bail!("Unsupported Swift helper architecture {other}"),
    };
    let toolchain = Toolchain {
        arch,
        flags: ["-O", "-sdk", sdk, "-target", target],
    };
    let mut hash = Sha256::new();
    hash.update(include_bytes!("guest_helper.rs"));
    hash.update(&input);
    hash.update(&compiler);
    hash.update(sdk.as_bytes());
    hash.update(fs::read(Path::new(sdk).join("SDKSettings.json"))?);
    hash.update(serde_json::to_vec(&toolchain)?);
    let key = hex::encode(hash.finalize());
    let binary = dir.join("helper");
    let entry = dir.join("entry.json");
    let cached = fs::read(&entry)
        .ok()
        .and_then(|data| serde_json::from_slice::<Value>(&data).ok())
        .filter(|v| v["key"] == key)
        .and_then(|v| {
            let digest = binary_hash(&binary).ok()?;
            (v["sha256"] == digest && fs::metadata(&binary).ok()?.mode() & 0o111 != 0)
                .then_some(digest)
        });
    let hit = cached.is_some();
    let digest = match cached {
        Some(digest) => digest,
        None => {
            let stable = dir.join("source.swift");
            store(&stable, &input)?;
            let partial = tempfile::Builder::new()
                .prefix("helper-")
                .suffix(".partial")
                .tempfile_in(&dir)?
                .into_temp_path();
            let mut compile = Command::new("xcrun");
            compile
                .arg("swiftc")
                .args(toolchain.flags)
                .arg(&stable)
                .arg("-o")
                .arg(&*partial);
            checked(build_process::capture_stderr(
                &mut compile,
                Duration::from_secs(60),
            )?)?;
            let digest = binary_hash(&partial)?;
            fs::set_permissions(&partial, fs::Permissions::from_mode(0o755))?;
            partial.persist(&binary)?;
            store(
                &entry,
                &serde_json::to_vec(
                    &json!({"key":key,"sha256":digest,"sdk":sdk,"compiler":String::from_utf8_lossy(&compiler),"role":role}),
                )?,
            )?;
            digest
        }
    };
    let event = json!({"role":role,"key":key,"sha256":digest,"cacheHit":hit,"wallMs":(start.elapsed().as_secs_f64()*1000.0).round() as u64});
    let mut line = serde_json::to_vec(&event)?;
    line.push(b'\n');
    fs::OpenOptions::new()
        .create(true)
        .append(true)
        .mode(0o666)
        .open(events)?
        .write_all(&line)?;
    println!("{}", binary.display());
    Ok(())
}
