//! One shared installation admission spans loaded-code validation through the actual socket bind.
use mcu_engine::{
    EngineSocketHost, EngineStartupAdmission, PrivateEngineConfiguration, PrivateEngineMode,
};
use std::{
    io::Write,
    os::unix::fs::{FileTypeExt, MetadataExt, OpenOptionsExt, PermissionsExt},
    path::PathBuf,
    time::{Duration, Instant},
};
pub fn private_configuration(
    engine_host: bool,
) -> Result<Option<PrivateEngineConfiguration>, String> {
    let configuration = mcu_engine::private_engine_configuration().map_err(|e| e.to_string())?;
    if engine_host
        && !configuration
            .as_ref()
            .is_some_and(|c| matches!(c.mode, PrivateEngineMode::EngineHost))
    {
        return Err("Engine-only mode requires the verified private VM configuration".into());
    }
    if !engine_host
        && configuration
            .as_ref()
            .is_some_and(|c| matches!(c.mode, PrivateEngineMode::EngineHost))
    {
        return Err(
            "Private mode requested an engine host but the engine-host argument is missing".into(),
        );
    }
    Ok(configuration)
}
pub fn release(
    admission: EngineStartupAdmission,
    host: &EngineSocketHost,
    private: bool,
) -> Result<(), String> {
    let receipt = if private {
        std::env::var_os("MACOS_COMPUTER_USE_STARTUP_ADMISSION_RECEIPT").map(PathBuf::from)
    } else {
        None
    };
    let evidence = if receipt.is_some() {
        Some(admission.evidence().map_err(|e| e.to_string())?)
    } else {
        None
    };
    drop(admission);
    if let Some(path) = receipt {
        let parent = host
            .path()
            .parent()
            .ok_or("Engine socket has no directory")?;
        if !path.is_absolute()
            || path.parent() != Some(parent)
            || path
                .file_name()
                .is_none_or(|name| name == "." || name == "..")
        {
            return Err("Startup receipt must be in the private socket directory".into());
        }
        let bytes=serde_json::to_vec(&serde_json::json!({"socketBound":host.path().symlink_metadata().is_ok_and(|m|m.file_type().is_socket()),"releasedBeforeOperationLoop":true,"admission":evidence})).map_err(|e|e.to_string())?;
        if bytes.len() > 16384 {
            return Err("Startup receipt exceeded its bound".into());
        }
        let mut file = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW)
            .open(path)
            .map_err(|e| e.to_string())?;
        file.write_all(&bytes)
            .and_then(|()| file.sync_all())
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}
/// Delay-only VM proof hook. The real socket remains unready until SystemUi is installed.
pub fn presentation_barrier(host: &EngineSocketHost, private: bool) -> Result<(), String> {
    let Some(path) = private
        .then(|| std::env::var_os("MACOS_COMPUTER_USE_STARTUP_PRESENTATION_RELEASE_FILE"))
        .flatten()
        .map(PathBuf::from)
    else {
        return Ok(());
    };
    if !path.is_absolute() || path.parent() != host.path().parent() {
        return Err("Presentation barrier must be in the private socket directory".into());
    }
    let start = Instant::now();
    loop {
        match std::fs::OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(&path)
        {
            Ok(file) => {
                let metadata = file.metadata().map_err(|e| e.to_string())?;
                if !metadata.is_file()
                    || metadata.uid() != unsafe { libc::geteuid() }
                    || metadata.permissions().mode() & 0o777 != 0o600
                    || metadata.nlink() != 1
                {
                    return Err("Presentation release file must be a real owned0600 file".into());
                }
                return Ok(());
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(e.to_string()),
        }
        if start.elapsed() > Duration::from_secs(15) {
            return Err("Presentation release barrier timed out".into());
        }
        std::thread::sleep(Duration::from_millis(20));
    }
}
