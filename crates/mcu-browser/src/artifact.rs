use crate::BrowserError;
use serde_json::{Value, json};
use std::{
    fs::{self, OpenOptions},
    io::{Read, Write},
    os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt},
    path::PathBuf,
};
pub(crate) fn root(kind: &str) -> Result<PathBuf, BrowserError> {
    let base = std::env::var_os("MACOS_COMPUTER_USE_ARTIFACT_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            PathBuf::from(std::env::var_os("HOME").unwrap_or_default())
                .join("Library/Caches/macos-computer-use/rust-artifacts")
        });
    let path = base.join(kind);
    if !path.is_absolute() {
        return Err(error());
    }
    fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(&path)
        .map_err(|_| error())?;
    let m = path.symlink_metadata().map_err(|_| error())?;
    if !m.is_dir() || m.uid() != unsafe { libc::geteuid() } || m.mode() & 0o077 != 0 {
        return Err(error());
    }
    Ok(path)
}
pub(crate) fn error() -> BrowserError {
    BrowserError::Uncertain(
        "browser artifact could not be finalized; no action was replayed".into(),
    )
}
pub(crate) fn save(
    kind: &str,
    name: &str,
    bytes: &[u8],
    metadata: &Value,
) -> Result<Value, BrowserError> {
    let directory = root(kind)?.join(uuid::Uuid::new_v4().to_string());
    fs::DirBuilder::new()
        .mode(0o700)
        .create(&directory)
        .map_err(|_| error())?;
    let path = directory.join(name);
    let temporary = directory.join("artifact.partial");
    let result = (|| {
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW)
            .open(&temporary)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        drop(file);
        let mut verify = Vec::new();
        OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW)
            .open(&temporary)?
            .take(bytes.len() as u64 + 1)
            .read_to_end(&mut verify)?;
        if verify != bytes {
            return Err(std::io::Error::other("artifact readback mismatch"));
        }
        fs::rename(&temporary, &path)
    })();
    if result.is_err() {
        let _ = fs::remove_dir_all(&directory);
        return Err(error());
    }
    let mut value = metadata.as_object().cloned().unwrap_or_default();
    value.insert("path".into(), json!(path));
    value.insert("bytes".into(), json!(bytes.len()));
    value.insert("sha256".into(), json!(crate::hash::sha256(bytes)));
    let summary = directory.join(if kind == "recordings" {
        "recording.json"
    } else {
        "summary.json"
    });
    let encoded = serde_json::to_vec_pretty(&value).map_err(|_| error())?;
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW)
        .open(&summary)
        .map_err(|_| error())?;
    file.write_all(&encoded).map_err(|_| error())?;
    file.sync_all().map_err(|_| error())?;
    value.insert("summaryPath".into(), json!(summary));
    Ok(Value::Object(value))
}
