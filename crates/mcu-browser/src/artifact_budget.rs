//! Retained artifacts have a shared admission budget. Published user outputs are never evicted.
use crate::BrowserError;
use std::{
    fs::{self, File, OpenOptions},
    os::{
        fd::AsRawFd,
        unix::fs::{MetadataExt, OpenOptionsExt},
    },
    path::{Path, PathBuf},
};
pub(crate) struct Admission {
    _file: File,
}
fn error() -> BrowserError {
    BrowserError::Operation {
        code: "browser_artifact_budget_exhausted".into(),
        uncertain: true,
    }
}
fn size(path: &Path) -> Result<u64, BrowserError> {
    let mut bytes = 0u64;
    let mut pending = vec![path.to_path_buf()];
    let mut count = 0;
    while let Some(path) = pending.pop() {
        for entry in fs::read_dir(path).map_err(|_| error())? {
            let entry = entry.map_err(|_| error())?;
            count += 1;
            if count > 16384 {
                return Err(error());
            }
            let m = entry.path().symlink_metadata().map_err(|_| error())?;
            if m.uid() != unsafe { libc::geteuid() } || m.file_type().is_symlink() {
                return Err(error());
            }
            if m.is_dir() {
                pending.push(entry.path());
            } else if m.is_file() {
                bytes = bytes.checked_add(m.len()).ok_or_else(error)?;
            } else {
                return Err(error());
            }
        }
    }
    Ok(bytes)
}
fn stale(path: &Path) -> bool {
    let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
        return false;
    };
    let Some(id) = name
        .strip_prefix('.')
        .and_then(|n| n.strip_suffix(".partial"))
    else {
        return false;
    };
    if uuid::Uuid::parse_str(id).is_err() {
        return false;
    }
    let marker = path.join("owner.json");
    let Ok(m) = marker.symlink_metadata() else {
        return false;
    };
    if !m.is_file()
        || m.uid() != unsafe { libc::geteuid() }
        || m.mode() & 0o077 != 0
        || m.nlink() != 1
        || m.len() > 1024
    {
        return false;
    }
    let Ok(bytes) = fs::read(marker) else {
        return false;
    };
    let Ok(value) = serde_json::from_slice::<serde_json::Value>(&bytes) else {
        return false;
    };
    let Some(pid) = value["pid"]
        .as_i64()
        .and_then(|p| i32::try_from(p).ok())
        .filter(|p| *p > 0)
    else {
        return false;
    };
    pid == std::process::id() as i32
        || (unsafe { libc::kill(pid, 0) } != 0
            && std::io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH))
}
pub(crate) fn admit(root: &Path, additional: u64) -> Result<Admission, BrowserError> {
    let file = OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(false)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(root.join(".artifact-lock"))
        .map_err(|_| error())?;
    let m = file.metadata().map_err(|_| error())?;
    if !m.is_file()
        || m.uid() != unsafe { libc::geteuid() }
        || m.mode() & 0o077 != 0
        || m.nlink() != 1
        || unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } != 0
    {
        return Err(error());
    }
    let entries = fs::read_dir(root)
        .map_err(|_| error())?
        .take(1025)
        .collect::<Result<Vec<_>, _>>()
        .map_err(|_| error())?;
    if entries.len() > 1024 {
        return Err(error());
    }
    let mut retained = 0u64;
    let mut directories = 0;
    for entry in entries {
        if entry.file_name() == ".artifact-lock" {
            continue;
        }
        let path = entry.path();
        let m = path.symlink_metadata().map_err(|_| error())?;
        if m.is_file()
            && m.uid() == unsafe { libc::geteuid() }
            && m.mode() & 0o077 == 0
            && m.nlink() == 1
        {
            retained = retained.checked_add(m.len()).ok_or_else(error)?;
            directories += 1;
            continue;
        }
        if !m.is_dir() || m.uid() != unsafe { libc::geteuid() } || m.mode() & 0o077 != 0 {
            return Err(error());
        }
        if stale(&path) {
            fs::remove_dir_all(&path).map_err(|_| error())?;
            continue;
        }
        directories += 1;
        retained = retained.checked_add(size(&path)?).ok_or_else(error)?;
    }
    if directories >= 512 || retained.saturating_add(additional) > 2 * 1024 * 1024 * 1024 {
        return Err(error());
    }
    Ok(Admission { _file: file })
}
pub(crate) fn owner_marker(directory: &Path) -> PathBuf {
    directory.join("owner.json")
}
