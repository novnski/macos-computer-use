//! Private EngineHost-only recording scheduling diagnostic. No public tool or input surface.
use super::{EngineError, Entry, failure};
use std::{
    fs::{self, OpenOptions},
    io::{Read, Write},
    os::unix::fs::{MetadataExt, OpenOptionsExt},
    path::Path,
    time::{Duration, Instant},
};

fn read_private(path: &Path) -> Result<Option<Vec<u8>>, EngineError> {
    let file = match OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW)
        .open(path)
    {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => {
            return Err(failure(
                "recording_test_barrier_invalid",
                "Diagnostic input could not be opened",
            ));
        }
    };
    let metadata = file.metadata().map_err(|_| {
        failure(
            "recording_test_barrier_invalid",
            "Diagnostic input metadata unavailable",
        )
    })?;
    if !metadata.is_file()
        || metadata.uid() != unsafe { libc::geteuid() }
        || metadata.mode() & 0o777 != 0o600
        || metadata.len() > 4096
    {
        return Err(failure(
            "recording_test_barrier_invalid",
            "Diagnostic input must be owned, private and bounded",
        ));
    }
    let mut bytes = Vec::new();
    file.take(4097).read_to_end(&mut bytes).map_err(|_| {
        failure(
            "recording_test_barrier_invalid",
            "Diagnostic input unreadable",
        )
    })?;
    if bytes.len() > 4096 {
        return Err(failure(
            "recording_test_barrier_invalid",
            "Diagnostic input grew beyond its bound",
        ));
    }
    Ok(Some(bytes))
}

fn receipt(path: &Path, value: serde_json::Value) -> Result<(), EngineError> {
    let extension = path
        .extension()
        .and_then(|value| value.to_str())
        .unwrap_or("receipt");
    let temporary = path.with_extension(format!("{extension}.partial"));
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&temporary)
        .map_err(|_| {
            failure(
                "recording_test_barrier_invalid",
                "Diagnostic receipt already exists or cannot be created",
            )
        })?;
    file.write_all(value.to_string().as_bytes()).map_err(|_| {
        failure(
            "recording_test_barrier_invalid",
            "Diagnostic receipt could not be written",
        )
    })?;
    drop(file);
    fs::hard_link(&temporary, path).map_err(|_| {
        failure(
            "recording_test_barrier_invalid",
            "Diagnostic receipt could not be published",
        )
    })?;
    fs::remove_file(temporary).map_err(|_| {
        failure(
            "recording_test_barrier_invalid",
            "Diagnostic temporary receipt could not be removed",
        )
    })
}

pub(super) fn wait(entry: &Entry, frames: u64) -> Result<(), EngineError> {
    if frames == 0 {
        return Ok(());
    }
    let Some(configured) = std::env::var_os("MACOS_COMPUTER_USE_RECORDING_TEST_BARRIER") else {
        return Ok(());
    };
    let Some(config) = crate::private_engine_configuration()? else {
        return Ok(());
    };
    if config.mode != crate::PrivateEngineMode::EngineHost {
        return Ok(());
    }
    let base = config.socket.with_file_name("recording-cancel-barrier");
    if Path::new(&configured) != base {
        return Err(failure(
            "recording_test_barrier_invalid",
            "Diagnostic path must belong to the validated private socket directory",
        ));
    }
    let arm = base.with_extension("arm");
    let Some(bytes) = read_private(&arm)? else {
        return Ok(());
    };
    let request: serde_json::Value = serde_json::from_slice(&bytes).map_err(|_| {
        failure(
            "recording_test_barrier_invalid",
            "Diagnostic arm must be JSON",
        )
    })?;
    let recording_id = entry
        .status
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .recording_id
        .clone();
    if request["session"].as_str() != Some(entry.owner.as_str())
        || request["recordingId"].as_str() != Some(recording_id.as_str())
    {
        return Ok(());
    }
    fs::remove_file(&arm).map_err(|_| {
        failure(
            "recording_test_barrier_invalid",
            "Diagnostic arm could not be consumed",
        )
    })?;
    receipt(
        &base.with_extension("entered"),
        serde_json::json!({"session":entry.owner,"recordingId":recording_id,"frames":frames}),
    )?;
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        if let Some(bytes) = read_private(&base.with_extension("release"))? {
            if bytes != b"release" {
                return Err(failure(
                    "recording_test_barrier_invalid",
                    "Diagnostic release has invalid content",
                ));
            }
            receipt(
                &base.with_extension("left"),
                serde_json::json!({"outcome":"released","frames":frames}),
            )?;
            return Ok(());
        }
        if Instant::now() >= deadline {
            receipt(
                &base.with_extension("left"),
                serde_json::json!({"outcome":"timeout","frames":frames}),
            )?;
            return Err(failure(
                "recording_test_barrier_timeout",
                "Recording diagnostic barrier reached its five-second bound",
            ));
        }
        // Deliberately postpone this worker's cancellation read until release. No engine,
        // recording, operator or native lock is held, so real operator controls stay live.
        std::thread::sleep(Duration::from_millis(5));
    }
}
