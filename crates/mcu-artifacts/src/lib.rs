//! Native storage accounting and marking for guest artifact snapshots.
pub mod policy;
use anyhow::{Context, Result, bail, ensure};
use rustix::{
    fd::OwnedFd,
    fs::{self, AtFlags, Dir, FileType, Mode, OFlags, Stat},
    io::Errno,
};
use std::{
    ffi::{CStr, OsStr},
    fs::File,
    io::Write,
    os::unix::ffi::OsStrExt,
    path::{Path, PathBuf},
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
    for e in Dir::read_from(fd)? {
        let e = e?;
        let name = e.file_name();
        if !matches!(name.to_bytes(), b"." | b"..") {
            visit(name)?;
        }
    }
    Ok(())
}
fn exists_at(dir: &OwnedFd, name: &Path) -> Result<bool> {
    match fs::statat(dir, name, AtFlags::SYMLINK_NOFOLLOW) {
        Ok(_) => Ok(true),
        Err(e) if missing(e) => Ok(false),
        Err(e) => Err(e.into()),
    }
}
fn root(path: &Path, what: &str, optional: bool) -> Result<Option<(OwnedFd, PathBuf)>> {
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
    std::fs::create_dir_all(path)?;
    let (dir, _) = root(path, "run", false)?.context("missing artifact run")?;
    let fd = match fs::openat(
        &dir,
        MARKER,
        OFlags::CREATE | OFlags::EXCL | OFlags::WRONLY | OFlags::CLOEXEC | OFlags::NOFOLLOW,
        Mode::from_raw_mode(0o666),
    ) {
        Ok(fd) => fd,
        Err(Errno::EXIST) => return Ok(()),
        Err(e) => return Err(e.into()),
    };
    if let Err(e) = File::from(fd).write_all(MARKER_BYTES) {
        let _ = fs::unlinkat(&dir, MARKER, AtFlags::empty());
        return Err(e.into());
    }
    Ok(())
}
fn sum_run(dir: &OwnedFd, path: &Path, max: u64, top: &Path, total: &mut u64) -> Result<()> {
    ensure!(
        !path
            .file_name()
            .is_some_and(|n| n.as_bytes().ends_with(b".app")),
        "loose app bundle in artifact output: {}",
        path.display()
    );
    names(dir, |n| {
        let stat = fs::statat(dir, n, AtFlags::SYMLINK_NOFOLLOW)?;
        match kind(&stat) {
            FileType::Directory => {
                let child = fs::openat(dir, n, DIRECTORY, Mode::empty())?;
                sum_run(&child, &child_path(path, n), max, top, total)?;
            }
            FileType::RegularFile => *total = total.saturating_add(charge(&stat)),
            FileType::Symlink => bail!(
                "redirected artifact metadata: {}",
                child_path(path, n).display()
            ),
            _ => bail!(
                "unsupported artifact metadata: {}",
                child_path(path, n).display()
            ),
        }
        ensure!(
            *total <= max,
            "run metadata budget exceeded: {}",
            top.display()
        );
        Ok(())
    })?;
    *total = total.saturating_add(charge(&fs::fstat(dir)?));
    ensure!(
        *total <= max,
        "run metadata budget exceeded: {}",
        top.display()
    );
    Ok(())
}
fn run(dir: &OwnedFd, path: &Path) -> Result<u64> {
    let max = policy::limit(policy::RUN_METADATA)?;
    let mut bytes = 0;
    sum_run(dir, path, max, path, &mut bytes)?;
    Ok(bytes)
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
