//! Private durable resource proof. A PID lookup failure is never treated as cleanup proof.
use crate::BrowserError;
use mcu_engine::{ProcessOwnerIdentity, SessionResourceRecovery};
use serde::{Deserialize, Serialize};
use std::{
    fs::{self, File, OpenOptions},
    io::{Read, Write},
    os::unix::fs::{MetadataExt, OpenOptionsExt},
    path::{Path, PathBuf},
};
pub(crate) const MARKER: &str = "mcu-resource.json";
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ResourceMarker {
    pub version: u32,
    pub recovery: SessionResourceRecovery,
    pub task_id: String,
    pub endpoint_id: Option<String>,
    pub registry: PathBuf,
    pub launch_phase: String,
    pub chrome_owner: Option<ProcessOwnerIdentity>,
    pub chrome_group: Option<i32>,
    pub chrome_executable: Option<PathBuf>,
    pub guardian: Option<ProcessOwnerIdentity>,
}
fn error() -> BrowserError {
    BrowserError::Uncertain(
        "browser resource proof is unavailable; cleanup ownership remains live".into(),
    )
}
pub(crate) fn private_directory(path: &Path) -> Result<(), BrowserError> {
    if !path.is_absolute()
        || path
            .file_name()
            .and_then(|n| n.to_str())
            .is_none_or(|n| uuid::Uuid::parse_str(n).is_err())
    {
        return Err(error());
    }
    let metadata = path.symlink_metadata().map_err(|_| error())?;
    if !metadata.is_dir()
        || metadata.uid() != unsafe { libc::geteuid() }
        || metadata.mode() & 0o077 != 0
        || fs::canonicalize(path).ok().as_deref() != Some(path)
    {
        return Err(error());
    }
    Ok(())
}
pub(crate) fn directory(recovery: &SessionResourceRecovery) -> Result<&Path, BrowserError> {
    recovery
        .profile_path
        .as_deref()
        .or(recovery.upload_root.as_deref())
        .ok_or_else(error)
}
fn checked_file(path: &Path) -> Result<File, BrowserError> {
    let file = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)
        .map_err(|_| error())?;
    let m = file.metadata().map_err(|_| error())?;
    if !m.is_file()
        || m.uid() != unsafe { libc::geteuid() }
        || m.mode() & 0o077 != 0
        || m.nlink() != 1
        || m.len() > 65536
    {
        return Err(error());
    }
    Ok(file)
}
fn read_at(
    recovery: &SessionResourceRecovery,
    root: &Path,
) -> Result<ResourceMarker, BrowserError> {
    private_directory(root)?;
    let mut bytes = Vec::new();
    checked_file(&root.join(MARKER))?
        .take(65537)
        .read_to_end(&mut bytes)
        .map_err(|_| error())?;
    if bytes.len() > 65536 {
        return Err(error());
    }
    let marker: ResourceMarker = serde_json::from_slice(&bytes).map_err(|_| error())?;
    let expected = &recovery.lease;
    let actual = &marker.recovery.lease;
    if marker.version != 1
        || actual.resource_id != expected.resource_id
        || actual.lease_token != expected.lease_token
        || actual.parent_session_id != expected.parent_session_id
        || actual.owner != expected.owner
        || actual.engine_instance_id != expected.engine_instance_id
        || marker.recovery.kind != recovery.kind
        || marker.recovery.profile_path != recovery.profile_path
        || marker.recovery.upload_root != recovery.upload_root
        || marker.recovery.engine_socket != recovery.engine_socket
    {
        return Err(error());
    }
    Ok(marker)
}
pub(crate) fn read(recovery: &SessionResourceRecovery) -> Result<ResourceMarker, BrowserError> {
    for root in [
        recovery.profile_path.as_deref(),
        recovery.upload_root.as_deref(),
    ]
    .into_iter()
    .flatten()
    {
        if !absent(root)? {
            return read_at(recovery, root);
        }
    }
    Err(error())
}
pub(crate) fn write(marker: &ResourceMarker) -> Result<(), BrowserError> {
    for root in [
        marker.recovery.profile_path.as_deref(),
        marker.recovery.upload_root.as_deref(),
    ]
    .into_iter()
    .flatten()
    {
        if !absent(root)? {
            write_at(marker, root)?;
        }
    }
    Ok(())
}
fn write_at(marker: &ResourceMarker, root: &Path) -> Result<(), BrowserError> {
    private_directory(root)?;
    let target = root.join(MARKER);
    if target.exists() {
        read_at(&marker.recovery, root)?;
    }
    let temporary = root.join(format!(".resource-{}.partial", uuid::Uuid::new_v4()));
    let bytes = serde_json::to_vec(marker).map_err(|_| error())?;
    if bytes.len() > 65536 {
        return Err(error());
    }
    let result = (|| {
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW)
            .open(&temporary)?;
        file.write_all(&bytes)?;
        file.sync_all()?;
        fs::rename(&temporary, target)?;
        OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_DIRECTORY)
            .open(root)?
            .sync_all()
    })();
    if result.is_err() {
        let _ = fs::remove_file(temporary);
    }
    result.map_err(|_| error())
}
pub(crate) fn absent(path: &Path) -> Result<bool, BrowserError> {
    match path.symlink_metadata() {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(true),
        Ok(_) => Ok(false),
        Err(_) => Err(error()),
    }
}
pub(crate) fn remove_upload_root(recovery: &SessionResourceRecovery) -> Result<(), BrowserError> {
    let Some(root) = recovery.upload_root.as_deref() else {
        return Ok(());
    };
    if absent(root)? {
        return Ok(());
    }
    private_directory(root)?;
    // The descriptor is engine-authorized and the private tuple marker binds this exact root.
    let marker = read(recovery)?;
    if marker.recovery.upload_root.as_deref() != Some(root) {
        return Err(error());
    }
    fs::remove_dir_all(root).map_err(|_| error())?;
    if !absent(root)? {
        return Err(error());
    }
    Ok(())
}
