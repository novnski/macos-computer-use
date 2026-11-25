//! Interrupted-install recovery and the read-only state doctor reports.
use super::{verify, verify_package};
use crate::{Failure, Result, runtime};
use serde_json::{Value, json};
use std::{
    fs,
    os::unix::fs::MetadataExt,
    path::{Path, PathBuf},
};

pub(super) fn default_destination() -> PathBuf {
    runtime::home().join("Applications/macOS Computer Use Worker.app")
}
/// Read-only state for doctor and diagnostics. No codesign, lock or recovery runs here.
pub fn state() -> Value {
    let destination = default_destination();
    let parent = destination.parent().unwrap_or(&destination);
    let link = runtime::home().join(".local/bin/mcu");
    let cli = match fs::symlink_metadata(&link) {
        Err(_) => "absent",
        Ok(metadata) if !metadata.file_type().is_symlink() => "foreign",
        Ok(_)
            if fs::read_link(&link).ok().as_deref()
                != Some(destination.join("Contents/MacOS/mcu").as_path()) =>
        {
            "foreign"
        }
        Ok(_) if !link.exists() => "dangling",
        Ok(_) => "installed",
    };
    json!({
        "destination": destination,
        "installed": destination.is_dir(),
        "rollbackAvailable": parent.join(".macos-computer-use-rollback.app").is_dir(),
        "pendingRecovery": fs::symlink_metadata(parent.join(".macos-computer-use-install.json")).is_ok(),
        "cliLink": cli,
    })
}
pub(super) fn recover(parent: &Path, destination: &Path, rollback: &Path) -> Result<()> {
    let journal = parent.join(".macos-computer-use-install.json");
    let bytes = match fs::read(&journal) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error.into()),
    };
    let metadata = fs::symlink_metadata(&journal)?;
    if !metadata.is_file()
        || metadata.file_type().is_symlink()
        || metadata.uid() != unsafe { libc::geteuid() }
        || metadata.mode() & 0o077 != 0
    {
        return Err(Failure::new(
            "unsafe_installation",
            "Unsafe installation recovery journal",
            1,
        ));
    }
    let state: Value = serde_json::from_slice(&bytes).map_err(|_| {
        Failure::new(
            "install_recovery_required",
            format!(
                "The installation journal {} cannot be read; nothing was changed. Inspect this directory before removing it",
                journal.display()
            ),
            1,
        )
    })?;
    if state["destination"] != json!(destination) {
        return Err(Failure::new(
            "install_recovery_required",
            "A different destination has an unfinished installation in this directory",
            1,
        ));
    }
    let managed = |key: &str, prefix: &str| -> Result<PathBuf> {
        let name = state[key].as_str().ok_or_else(|| {
            Failure::new(
                "install_recovery_required",
                "Invalid transaction journal",
                1,
            )
        })?;
        if !name.starts_with(prefix)
            || !name.ends_with(".app")
            || name.contains('/')
            || name.contains('\\')
        {
            return Err(Failure::new(
                "install_recovery_required",
                "Invalid transaction path",
                1,
            ));
        }
        Ok(parent.join(name))
    };
    let stage = managed("stage", ".macos-computer-use-stage-")?;
    let retired = managed("retired", ".macos-computer-use-retired-")?;
    // The journal is written only after the source and its private stage have been verified.
    // Older journals predate the current layout. Recovery only discards that stage or checks
    // the already-installed destination; it never promotes a journaled stage into place.
    let installed_predecessor = match state.get("installedPredecessor") {
        None => true,
        Some(Value::Bool(value)) => *value,
        _ => {
            return Err(Failure::new(
                "unsafe_installation",
                "Invalid installation journal layout",
                1,
            ));
        }
    };
    // Not committed: the stage never moved, or a failure removed it before a destination existed.
    // A first install has no predecessor to restore, so both restores depend on what is present.
    if stage.exists() || !destination.exists() {
        if stage.exists() {
            verify_package(&stage, true, installed_predecessor)?;
        }
        if !destination.exists() && rollback.exists() {
            verify(rollback, false)?;
            fs::rename(rollback, destination)?;
        }
        if retired.exists() && !rollback.exists() {
            verify(&retired, false)?;
            fs::rename(&retired, rollback)?;
        }
        if stage.exists() {
            fs::remove_dir_all(stage)?;
        }
    } else {
        verify_package(destination, true, installed_predecessor)?;
        if retired.exists() {
            verify(&retired, false)?;
            fs::remove_dir_all(retired)?;
        }
    }
    fs::remove_file(journal)?;
    Ok(())
}
