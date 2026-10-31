use crate::BrowserError;
use serde_json::{Value, json};
use std::{
    fs::{self, OpenOptions},
    io::{Read, Write},
    os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt},
    path::{Path, PathBuf},
};
pub(crate) fn root(kind: &str) -> Result<PathBuf, BrowserError> {
    let base = std::env::var_os("MACOS_COMPUTER_USE_ARTIFACT_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            PathBuf::from(std::env::var_os("HOME").unwrap_or_default())
                .join("Library/Caches/macos-computer-use/rust-artifacts")
        });
    let path = if kind == "downloads" {
        std::env::var_os("MACOS_COMPUTER_USE_DOWNLOAD_DIR")
            .map(PathBuf::from)
            .unwrap_or_else(|| base.join(kind))
    } else {
        base.join(kind)
    };
    if !path.is_absolute() {
        return Err(error());
    }
    fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(&path)
        .map_err(|_| error())?;
    let m = path.symlink_metadata().map_err(|_| error())?;
    if !m.is_dir()
        || m.uid() != unsafe { libc::geteuid() }
        || m.mode() & 0o077 != 0
        || fs::canonicalize(&path).ok().as_ref() != Some(&path)
    {
        return Err(error());
    }
    Ok(path)
}
pub(crate) fn error() -> BrowserError {
    BrowserError::Uncertain(
        "browser artifact could not be finalized; no action was replayed".into(),
    )
}
fn write_verified(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW)
        .open(path)?;
    file.write_all(bytes)?;
    file.sync_all()?;
    drop(file);
    let mut file = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW)
        .open(path)?;
    let mut buffer = [0u8; 65536];
    let mut at = 0;
    loop {
        let count = file.read(&mut buffer)?;
        if count == 0 {
            break;
        }
        if bytes.get(at..at + count) != Some(&buffer[..count]) {
            return Err(std::io::Error::other("artifact readback mismatch"));
        }
        at += count;
    }
    if at != bytes.len() {
        return Err(std::io::Error::other("artifact readback length mismatch"));
    }
    Ok(())
}
pub(crate) fn save_with_frames(
    kind: &str,
    name: &str,
    bytes: &[u8],
    metadata: &Value,
    frames: Vec<(String, Vec<u8>)>,
    cancellation: Option<&tokio_util::sync::CancellationToken>,
    deadline: Option<std::time::Instant>,
) -> Result<Value, BrowserError> {
    let base = root(kind)?;
    let retained = frames
        .iter()
        .map(|(_, bytes)| bytes.len() as u64)
        .sum::<u64>();
    let _admission =
        crate::artifact_budget::admit(&base, bytes.len() as u64 + retained + 1024 * 1024)?;
    let id = uuid::Uuid::new_v4().to_string();
    let directory = base.join(&id);
    let payload = if (matches!(kind, "downloads" | "uploads") || kind.starts_with("uploads/")) {
        PathBuf::from("payload").join(name)
    } else {
        PathBuf::from(name)
    };
    let temporary = base.join(format!(".{id}.partial"));
    fs::DirBuilder::new()
        .mode(0o700)
        .create(&temporary)
        .map_err(|_| error())?;
    let result = (|| {
        let check = || {
            if cancellation.is_some_and(|c| c.is_cancelled())
                || deadline.is_some_and(|d| std::time::Instant::now() >= d)
            {
                Err(std::io::Error::other(
                    "artifact cancelled before publication",
                ))
            } else {
                Ok(())
            }
        };
        check()?;
        write_verified(
            &crate::artifact_budget::owner_marker(&temporary),
            serde_json::json!({"pid":std::process::id()})
                .to_string()
                .as_bytes(),
        )?;
        if payload.parent().is_some_and(|p| !p.as_os_str().is_empty()) {
            fs::DirBuilder::new()
                .mode(0o700)
                .create(temporary.join("payload"))?;
        }
        write_verified(&temporary.join(&payload), bytes)?;
        let mut value = metadata.as_object().cloned().unwrap_or_default();
        value.insert("path".into(), json!(directory.join(&payload)));
        value.insert("bytes".into(), json!(bytes.len()));
        value.insert("sha256".into(), json!(crate::hash::sha256(bytes)));
        if !frames.is_empty() {
            fs::DirBuilder::new()
                .mode(0o700)
                .create(temporary.join("frames"))?;
            let mut paths = Vec::new();
            for (name, bytes) in frames {
                check()?;
                write_verified(&temporary.join("frames").join(&name), &bytes)?;
                paths.push(directory.join("frames").join(name));
            }
            value.insert("framePaths".into(), json!(paths));
        }
        let summary = if kind == "recordings" {
            "recording.json"
        } else {
            "summary.json"
        };
        value.insert("summaryPath".into(), json!(directory.join(summary)));
        if kind == "recordings" {
            value.insert("manifest".into(), json!(directory.join(summary)));
        }
        let encoded = serde_json::to_vec_pretty(&value)
            .map_err(|_| std::io::Error::other("metadata encoding failed"))?;
        write_verified(&temporary.join(summary), &encoded)?;
        OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_DIRECTORY)
            .open(&temporary)?
            .sync_all()?;
        check()?;
        fs::rename(&temporary, &directory)?;
        let _ = fs::remove_file(crate::artifact_budget::owner_marker(&directory));
        Ok::<_, std::io::Error>(Value::Object(value))
    })();
    if result.is_err() {
        let _ = fs::remove_dir_all(&temporary);
    }
    result.map_err(|_| error())
}

pub(crate) fn save_controlled(
    kind: &str,
    name: &str,
    bytes: &[u8],
    metadata: &Value,
    cancellation: &tokio_util::sync::CancellationToken,
    deadline: std::time::Instant,
) -> Result<Value, BrowserError> {
    save_with_frames(
        kind,
        name,
        bytes,
        metadata,
        Vec::new(),
        Some(cancellation),
        Some(deadline),
    )
}
