//! Explicit VM-only synchronization of real recording paths, never a replacement encoder/capture.
use super::{EngineError, Entry, RequestControl, failure};
use std::{
    fs,
    os::unix::fs::{MetadataExt, OpenOptionsExt},
    path::PathBuf,
    time::{Duration, Instant},
};

fn directory() -> Result<Option<PathBuf>, EngineError> {
    if std::env::var("MACOS_COMPUTER_USE_E2E_VM").as_deref() != Ok("1") {
        return Ok(None);
    }
    let Some(directory) = std::env::var_os("MACOS_COMPUTER_USE_RECORDING_E2E_BARRIERS") else {
        return Ok(None);
    };
    // Setting an environment variable on the user's Mac cannot enable these checkpoints.
    let mut present = 0_i32;
    let mut length = std::mem::size_of_val(&present);
    if unsafe {
        libc::sysctlbyname(
            c"kern.hv_vmm_present".as_ptr(),
            (&mut present as *mut i32).cast(),
            &mut length,
            std::ptr::null_mut(),
            0,
        )
    } != 0
        || present != 1
    {
        return Ok(None);
    }
    let directory = PathBuf::from(directory);
    let metadata = fs::symlink_metadata(&directory).map_err(|_| fault())?;
    if !directory.is_absolute()
        || !metadata.is_dir()
        || metadata.uid() != unsafe { libc::geteuid() }
        || metadata.mode() & 0o077 != 0
    {
        return Err(fault());
    }
    Ok(Some(directory))
}

pub(super) fn checkpoint(
    name: &str,
    entry: &Entry,
    control: &RequestControl,
    error: Option<&str>,
) -> Result<(), EngineError> {
    let Some(directory) = directory()? else {
        return Ok(());
    };
    if !directory.join(format!("{name}.arm")).is_file() {
        return Ok(());
    }
    let status = entry.status.lock().unwrap().clone();
    let receipt =
        serde_json::json!({"recordingId":status.recording_id,"state":status.state,"error":error});
    let write = |suffix: &str, bytes: &[u8]| {
        use std::io::Write;
        let temporary = directory.join(format!("{name}.{suffix}.writing"));
        fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW)
            .open(&temporary)
            .and_then(|mut file| file.write_all(bytes))
            .and_then(|()| fs::rename(&temporary, directory.join(format!("{name}.{suffix}"))))
            .map_err(|_| fault())
    };
    write("reached", receipt.to_string().as_bytes())?;
    let deadline = Instant::now() + Duration::from_secs(10);
    let mut interrupted = false;
    let mut stopped = false;
    while !directory.join(format!("{name}.release")).is_file() {
        if !interrupted && control.check_before_dispatch().is_err() {
            write("interrupted", b"observed")?;
            interrupted = true;
        }
        if !stopped && let Some(reason) = *entry.stop.lock().unwrap() {
            write("stopped", reason.as_bytes())?;
            stopped = true;
        }
        if Instant::now() >= deadline {
            return Err(fault());
        }
        std::thread::sleep(Duration::from_millis(2));
    }
    Ok(())
}

/// The VM fault occurs only after a real masked capture and the first native encoded frame.
/// This exercises the frame decoder's error path without replacing the AVFoundation writer.
pub(super) fn frame(entry: &Entry, png: &mut Vec<u8>) -> Result<(), EngineError> {
    if entry.status.lock().unwrap().frames > 0
        && directory()?
            .is_some_and(|directory| directory.join("encoder-invalid-frame.arm").is_file())
    {
        png.clear();
    }
    Ok(())
}

fn fault() -> EngineError {
    failure(
        "recording_e2e_checkpoint_failed",
        "VM recording checkpoint failed or timed out",
    )
}
