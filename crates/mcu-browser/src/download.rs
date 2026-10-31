use crate::BrowserError;
use base64::{Engine as _, engine::general_purpose::STANDARD};
use serde_json::{Value, json};
use std::{
    fs::{self, OpenOptions},
    io::Write,
    os::unix::fs::{DirBuilderExt, OpenOptionsExt, PermissionsExt},
    path::PathBuf,
};

/// Publish a complete artifact once. Browser response bytes are never fetched a second time.
pub(crate) fn save(value: Value) -> Result<Value, BrowserError> {
    let error = || {
        BrowserError::Uncertain(
            "download artifact could not be saved; the triggering input is not replayed".into(),
        )
    };
    let chunks = value["chunks"]
        .as_array()
        .filter(|rows| rows.len() <= 256)
        .ok_or_else(error)?;
    let mut bytes = Vec::new();
    for chunk in chunks {
        let chunk = chunk
            .as_str()
            .filter(|s| s.len() <= 400_000)
            .ok_or_else(error)?;
        let decoded = STANDARD.decode(chunk).map_err(|_| error())?;
        if bytes.len() + decoded.len() > 16 * 1024 * 1024 {
            return Err(error());
        }
        bytes.extend(decoded);
    }
    if value["bytes"].as_u64() != Some(bytes.len() as u64) {
        return Err(error());
    }
    let root = std::env::var_os("MACOS_COMPUTER_USE_DOWNLOAD_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            PathBuf::from(std::env::var_os("HOME").unwrap_or_default())
                .join("Library/Caches/macos-computer-use/rust-downloads")
        });
    if !root.is_absolute() {
        return Err(error());
    }
    fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(&root)
        .map_err(|_| error())?;
    let metadata = root.symlink_metadata().map_err(|_| error())?;
    if !metadata.is_dir() || metadata.permissions().mode() & 0o077 != 0 {
        return Err(error());
    }
    let name = value["filename"]
        .as_str()
        .unwrap_or("download")
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || ".-_ ".contains(*c))
        .take(100)
        .collect::<String>();
    let name = if name.is_empty() || name == "." || name == ".." {
        "download"
    } else {
        &name
    };
    let path = root.join(format!("{}-{name}", uuid::Uuid::new_v4()));
    let temporary = path.with_extension("partial");
    let result = (|| {
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW)
            .open(&temporary)?;
        file.write_all(&bytes)?;
        file.sync_all()?;
        fs::rename(&temporary, &path)
    })();
    if result.is_err() {
        let _ = fs::remove_file(&temporary);
        return Err(error());
    }
    Ok(
        json!({"path":path,"filename":name,"bytes":bytes.len(),"url":value["url"],"delivery":"delivered_unverified"}),
    )
}
