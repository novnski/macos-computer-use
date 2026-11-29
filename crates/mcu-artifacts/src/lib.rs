//! Native storage accounting and marking for guest artifact snapshots.
mod directories;
mod export;
pub use export::{Exported, export};
mod links;
pub mod policy;
mod publication;
mod restore;
mod snapshot;
use anyhow::{Context, Result, bail, ensure};
pub use restore::restore;
use rustix::{
    fd::OwnedFd,
    fs::{self, AtFlags, FileType, Mode, OFlags, Stat},
    io::Errno,
};
pub use snapshot::{Verified, acknowledge, verify};
use std::{
    ffi::{CStr, OsStr},
    fs::File,
    io::Write,
    os::unix::ffi::OsStrExt,
    path::{Component, Path, PathBuf},
    sync::atomic::{AtomicU64, Ordering},
};

const DIRECTORY: OFlags = OFlags::RDONLY
    .union(OFlags::DIRECTORY)
    .union(OFlags::NOFOLLOW)
    .union(OFlags::CLOEXEC);
const MARKER: &str = "artifact-format.json";
const MARKER_BYTES: &[u8] = br#"{"version":1,"format":"sha256-artifact-snapshot"}"#;
fn missing(e: Errno) -> bool {
    matches!(e, Errno::NOENT | Errno::NOTDIR)
}
fn charge(s: &Stat) -> u64 {
    (s.st_size as u64).max((s.st_blocks as u64).saturating_mul(512))
}
fn kind(s: &Stat) -> FileType {
    FileType::from_raw_mode(s.st_mode)
}
fn child_path(p: &Path, n: &CStr) -> PathBuf {
    p.join(OsStr::from_bytes(n.to_bytes()))
}
fn names(fd: &OwnedFd, mut visit: impl FnMut(&CStr) -> Result<()>) -> Result<()> {
    use std::{
        io,
        os::fd::{AsRawFd, IntoRawFd},
        ptr::{self, NonNull},
    };
    struct Stream(NonNull<libc::DIR>);
    impl Drop for Stream {
        fn drop(&mut self) {
            unsafe {
                libc::closedir(self.0.as_ptr());
            }
        }
    }
    // An independent file description keeps each iterator's cursor private.
    let cursor = fs::openat(fd, c".", DIRECTORY, Mode::empty())?;
    let stream = NonNull::new(unsafe { libc::fdopendir(cursor.as_raw_fd()) })
        .ok_or_else(io::Error::last_os_error)?;
    let _ = cursor.into_raw_fd(); // closedir owns this descriptor on success.
    let stream = Stream(stream);
    loop {
        // readdir returns null for EOF and for errors; errno distinguishes them.
        unsafe {
            *libc::__error() = 0;
        }
        let entry = unsafe { libc::readdir(stream.0.as_ptr()) };
        if entry.is_null() {
            let error = io::Error::last_os_error();
            if error.raw_os_error() == Some(0) {
                return Ok(());
            }
            return Err(error.into());
        }
        // Darwin's shared filesystems may pack dirents on four-byte boundaries.
        // Project only the byte-aligned name; never form a reference to the struct.
        let name = unsafe { CStr::from_ptr(ptr::addr_of!((*entry).d_name).cast()) };
        if !matches!(name.to_bytes(), b"." | b"..") {
            visit(name)?;
        }
    }
}
fn exists_at(dir: &OwnedFd, name: &Path) -> Result<bool> {
    match fs::statat(dir, name, AtFlags::SYMLINK_NOFOLLOW) {
        Ok(_) => Ok(true),
        Err(e) if missing(e) => Ok(false),
        Err(e) => Err(e.into()),
    }
}
fn absolute(path: &Path) -> Result<PathBuf> {
    let mut output = PathBuf::new();
    for part in std::env::current_dir()?.join(path).components() {
        match part {
            Component::CurDir => {}
            Component::ParentDir => {
                output.pop();
            }
            part => output.push(part.as_os_str()),
        }
    }
    Ok(output)
}
fn root(path: &Path, what: &str, optional: bool) -> Result<Option<(OwnedFd, PathBuf)>> {
    let normalized = absolute(path)?;
    let path = normalized.as_path();
    let meta = match std::fs::symlink_metadata(path) {
        Ok(m) => m,
        Err(e)
            if optional
                && matches!(
                    e.kind(),
                    std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory
                ) =>
        {
            return Ok(None);
        }
        Err(e) => return Err(e.into()),
    };
    ensure!(meta.is_dir(), "redirected artifact {what}");
    // A configured cache parent may be an alias; the supplied final node must be a real directory.
    let fd = fs::open(path, DIRECTORY, Mode::empty())?;
    Ok(Some((fd, path.canonicalize()?)))
}
pub fn mark_run(path: &Path) -> Result<()> {
    let path = absolute(path)?;
    std::fs::create_dir_all(&path)?;
    let (dir, _) = root(&path, "run", false)?.context("missing artifact run")?;
    atomic_file(&dir, MARKER, MARKER_BYTES, false, None)
}
fn temporary(dir: &OwnedFd, mode: Mode) -> Result<(String, File)> {
    static NEXT: AtomicU64 = AtomicU64::new(0);
    loop {
        let name = format!(
            ".artifact-format-{}-{}.tmp",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        );
        match fs::openat(
            dir,
            name.as_str(),
            OFlags::CREATE | OFlags::EXCL | OFlags::RDWR | OFlags::CLOEXEC | OFlags::NOFOLLOW,
            mode,
        ) {
            Ok(fd) => return Ok((name, File::from(fd))),
            Err(Errno::EXIST) => continue,
            Err(e) => return Err(e.into()),
        }
    }
}
fn atomic_file(
    dir: &OwnedFd,
    target: &str,
    bytes: &[u8],
    replace: bool,
    original_mode: Option<Mode>,
) -> Result<()> {
    if !replace && exists_at(dir, Path::new(target))? {
        return Ok(());
    }
    let (name, mut f) = temporary(dir, Mode::from_raw_mode(0o666))?;
    let publish = (|| -> Result<()> {
        if let Some(mode) = original_mode {
            fs::fchmod(&f, mode)?;
        }
        f.write_all(bytes)?;
        match fs::linkat(dir, name.as_str(), dir, target, AtFlags::empty()) {
            Ok(()) => Ok(()),
            Err(Errno::EXIST) if !replace => Ok(()),
            Err(Errno::EXIST) => {
                // Existing receipt: use only the exact inode we can write. Opening
                // without truncation leaves a newly installed read-only receipt intact.
                let prior = fs::openat(
                    dir,
                    target,
                    OFlags::WRONLY | OFlags::CLOEXEC | OFlags::NOFOLLOW | OFlags::NONBLOCK,
                    Mode::empty(),
                )?;
                let mut existing = File::from(prior);
                let current = fs::fstat(&existing)?;
                ensure!(
                    kind(&current) == FileType::RegularFile,
                    "redirected artifact receipt"
                );
                existing
                    .try_lock()
                    .context("artifact verification receipt is busy")?;
                let named = || -> Result<bool> {
                    let s = fs::statat(dir, target, AtFlags::SYMLINK_NOFOLLOW)?;
                    Ok((s.st_dev, s.st_ino) == (current.st_dev, current.st_ino))
                };
                ensure!(named()?, "artifact receipt changed");
                existing.write_all(bytes)?;
                existing.set_len(bytes.len() as u64)?;
                ensure!(named()?, "artifact receipt changed");
                Ok(())
            }
            Err(e) => Err(e.into()),
        }
    })();
    let removed = fs::unlinkat(dir, name.as_str(), AtFlags::empty());
    publish?;
    removed?;
    Ok(())
}
fn require_guest() -> Result<()> {
    ensure!(
        std::env::var("MACOS_COMPUTER_USE_E2E_VM").as_deref() == Ok("1") && {
            let r = std::process::Command::new("/usr/sbin/sysctl")
                .args(["-n", "kern.hv_vmm_present"])
                .output()?;
            r.status.success() && r.stdout.trim_ascii() == b"1"
        },
        "artifact export/restore/acknowledge is guest-only"
    );
    Ok(())
}

// Reopen each pending branch beneath the original descriptor. Traversal costs
// a bounded number of descriptors even when the tree is deeper than RLIMIT_NOFILE.
fn open_branch(base: &OwnedFd, relative: &Path) -> Result<OwnedFd> {
    let mut fd = rustix::io::dup(base)?;
    for component in relative.components() {
        fd = fs::openat(&fd, component.as_os_str(), DIRECTORY, Mode::empty())?;
    }
    Ok(fd)
}
fn run(dir: &OwnedFd, path: &Path) -> Result<u64> {
    let max = policy::limit(policy::RUN_METADATA)?;
    let initial = fs::fstat(dir)?;
    let mut pending = vec![(PathBuf::new(), initial.st_dev, initial.st_ino)];
    let mut total = 0u64;
    while let Some((relative, device, inode)) = pending.pop() {
        let fd = open_branch(dir, &relative)?;
        let meta = fs::fstat(&fd)?;
        ensure!(
            (meta.st_dev, meta.st_ino) == (device, inode),
            "artifact metadata changed during scan"
        );
        let current = if relative.as_os_str().is_empty() {
            path.to_owned()
        } else {
            path.join(&relative)
        };
        ensure!(
            !current
                .file_name()
                .is_some_and(|n| n.as_bytes().ends_with(b".app")),
            "loose app bundle in artifact output: {}",
            current.display()
        );
        names(&fd, |n| {
            let stat = fs::statat(&fd, n, AtFlags::SYMLINK_NOFOLLOW)?;
            match kind(&stat) {
                FileType::Directory => {
                    pending.push((child_path(&relative, n), stat.st_dev, stat.st_ino))
                }
                FileType::RegularFile => total = total.saturating_add(charge(&stat)),
                FileType::Symlink => bail!(
                    "redirected artifact metadata: {}",
                    child_path(&current, n).display()
                ),
                _ => bail!(
                    "unsupported artifact metadata: {}",
                    child_path(&current, n).display()
                ),
            }
            ensure!(
                total <= max,
                "run metadata budget exceeded: {}",
                path.display()
            );
            Ok(())
        })?;
        total = total.saturating_add(charge(&meta));
        ensure!(
            total <= max,
            "run metadata budget exceeded: {}",
            path.display()
        );
    }
    Ok(total)
}
pub fn run_metadata(path: &Path) -> Result<u64> {
    let (dir, path) = root(path, "run", false)?.context("missing artifact run")?;
    run(&dir, &path)
}
fn lower_hex(s: &[u8]) -> bool {
    s.iter()
        .all(|&b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}
fn store(output: &OwnedFd) -> Result<u64> {
    let dir = match fs::openat(output, "_artifact-objects", DIRECTORY, Mode::empty()) {
        Ok(d) => d,
        Err(Errno::NOENT) => return Ok(0),
        Err(e) => return Err(e).context("redirected artifact directory: _artifact-objects"),
    };
    let mut bytes = 0u64;
    names(&dir, |prefix| {
        let p = prefix.to_bytes();
        ensure!(
            p.len() == 2 && lower_hex(p),
            "unexpected artifact store entry"
        );
        let shard = fs::openat(&dir, prefix, DIRECTORY, Mode::empty())
            .context("redirected artifact directory: object prefix")?;
        names(&shard, |n| {
            let Some(h) = n.to_bytes().strip_suffix(b".blob") else {
                bail!("unexpected artifact object name")
            };
            ensure!(
                h.len() == 64 && h.starts_with(p) && lower_hex(h),
                "unexpected artifact object name"
            );
            let stat = fs::statat(&shard, n, AtFlags::SYMLINK_NOFOLLOW)?;
            ensure!(
                kind(&stat) == FileType::RegularFile,
                "artifact object is not a regular file"
            );
            bytes = bytes.saturating_add(charge(&stat));
            Ok(())
        })
    })?;
    Ok(bytes)
}
fn dated(n: &[u8]) -> bool {
    n.strip_prefix(b"approve-")
        .or_else(|| n.strip_prefix(b"check-"))
        .and_then(|v| v.strip_suffix(b"Z"))
        .is_some_and(|s| {
            !s.is_empty()
                && s.iter()
                    .all(|b| b.is_ascii_digit() || matches!(b, b'T' | b'-'))
        })
}
pub struct Capacity {
    pub payload_bytes: u64,
    pub metadata_bytes: u64,
}
pub fn output_capacity(path: &Path) -> Result<Capacity> {
    policy::environment()?; // Validate all overrides even if the output directory has not been created.
    let metadata_max = policy::limit(policy::METADATA)?;
    let payload_max = policy::limit(policy::STORE)?;
    let mut usage = Capacity {
        payload_bytes: 0,
        metadata_bytes: 0,
    };
    let Some((dir, path)) = root(path, "output", true)? else {
        return Ok(usage);
    };
    usage.payload_bytes = store(&dir)?;
    ensure!(
        usage.payload_bytes <= payload_max,
        "artifact budget exceeded: store"
    );
    names(&dir, |n| {
        let relative = Path::new(OsStr::from_bytes(n.to_bytes()));
        if dated(n.to_bytes())
            || exists_at(&dir, &relative.join(MARKER))?
            || exists_at(&dir, &relative.join("artifacts.json"))?
        {
            let child =
                fs::openat(&dir, n, DIRECTORY, Mode::empty()).context("redirected artifact run")?;
            usage.metadata_bytes = usage
                .metadata_bytes
                .saturating_add(run(&child, &path.join(relative))?);
            ensure!(
                usage.metadata_bytes <= metadata_max,
                "artifact metadata budget exceeded: archive evidence before another run"
            );
        }
        Ok(())
    })?;
    Ok(usage)
}
pub fn session_capacity(path: &Path) -> Result<u64> {
    let max = policy::limit(policy::SESSION)?;
    let Some((dir, path)) = root(path, "sessions", true)? else {
        return Ok(0);
    };
    let mut bytes = 0u64;
    names(&dir, |n| {
        let stat = fs::statat(&dir, n, AtFlags::SYMLINK_NOFOLLOW)?;
        let amount = match kind(&stat) {
            FileType::Directory => run(
                &fs::openat(&dir, n, DIRECTORY, Mode::empty())?,
                &child_path(&path, n),
            )?,
            FileType::RegularFile => charge(&stat),
            _ => bail!("redirected artifact session metadata"),
        };
        bytes = bytes.saturating_add(amount);
        ensure!(
            bytes <= max,
            "session metadata budget exceeded: archive evidence before another run"
        );
        Ok(())
    })?;
    Ok(bytes)
}
