//! Download objects use opaque session-owned artifacts, never caller-selected source paths.
use crate::{BrowserControl, BrowserError, BrowserSession};
use serde_json::{Value, json};
use std::{
    fs::{self, File, OpenOptions},
    io::{Read, Seek, SeekFrom, Write},
    os::unix::fs::{MetadataExt, OpenOptionsExt},
    path::{Path, PathBuf},
    time::Instant,
};
#[derive(Clone)]
pub(crate) struct SavedArtifact {
    pub handle: String,
    pub path: PathBuf,
    pub deleted: bool,
}
impl BrowserSession {
    pub(crate) fn remember_download(
        &self,
        binding: &crate::session::Binding,
        mut value: Value,
    ) -> Result<Value, BrowserError> {
        let path = value["path"]
            .as_str()
            .ok_or_else(crate::artifact::error)?
            .into();
        let mut state = self.state.lock().expect("browser session");
        let handle = state
            .bindings
            .iter()
            .find(|(_, b)| std::sync::Arc::ptr_eq(&b.client, &binding.client))
            .map(|(id, _)| id.clone())
            .ok_or(BrowserError::Cancelled)?;
        if state.artifacts.len() >= 128 {
            return Err(BrowserError::Uncertain(
                "download was saved but its object capacity is exhausted".into(),
            ));
        }
        let id = uuid::Uuid::new_v4().to_string();
        state.artifacts.insert(
            id.clone(),
            SavedArtifact {
                handle,
                path,
                deleted: false,
            },
        );
        value["artifactId"] = json!(id);
        Ok(value)
    }
    pub(crate) async fn download_artifact(
        &self,
        handle: &str,
        params: serde_json::Map<String, Value>,
        control: BrowserControl,
    ) -> Result<Value, BrowserError> {
        if params
            .keys()
            .any(|k| !["id", "action", "path", "offset", "length"].contains(&k.as_str()))
        {
            return Err(BrowserError::Scope("unknown download object option".into()));
        }
        let id = params
            .get("id")
            .and_then(Value::as_str)
            .ok_or_else(|| BrowserError::Scope("download object identity required".into()))?
            .to_owned();
        let artifact = self
            .state
            .lock()
            .expect("browser session")
            .artifacts
            .get(&id)
            .filter(|a| a.handle == handle)
            .cloned()
            .ok_or_else(|| {
                BrowserError::Scope("download object not owned by this browser session".into())
            })?;
        let deleting = params.get("action").and_then(Value::as_str) == Some("delete");
        let until = Instant::now() + control.deadline;
        let result = tokio::task::spawn_blocking(move || perform(artifact, params, control, until))
            .await
            .map_err(|_| crate::artifact::error())??;
        if deleting
            && let Some(artifact) = self
                .state
                .lock()
                .expect("browser session")
                .artifacts
                .get_mut(&id)
        {
            artifact.deleted = true;
        }
        Ok(result)
    }
}
fn perform(
    artifact: SavedArtifact,
    params: serde_json::Map<String, Value>,
    control: BrowserControl,
    until: Instant,
) -> Result<Value, BrowserError> {
    let check = || {
        if control.cancellation.is_cancelled() || Instant::now() >= until {
            Err(crate::artifact::error())
        } else {
            Ok(())
        }
    };
    check()?;
    let action = params.get("action").and_then(Value::as_str).unwrap_or("");
    if action == "status" {
        return Ok(json!({"deleted":artifact.deleted,"path":artifact.path}));
    }
    if artifact.deleted {
        return Err(BrowserError::Operation {
            code: "download_deleted".into(),
            uncertain: false,
        });
    }
    let mut file = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(&artifact.path)
        .map_err(|_| crate::artifact::error())?;
    let metadata = file.metadata().map_err(|_| crate::artifact::error())?;
    if !metadata.is_file()
        || metadata.uid() != unsafe { libc::geteuid() }
        || metadata.mode() & 0o077 != 0
        || metadata.nlink() != 1
        || metadata.len() > 64 * 1024 * 1024
    {
        return Err(crate::artifact::error());
    }
    match action {
        "delete" => {
            check()?;
            fs::remove_file(&artifact.path).map_err(|_| crate::artifact::error())?;
            Ok(json!({"deleted":true}))
        }
        "save_as" => {
            let target = params
                .get("path")
                .and_then(Value::as_str)
                .filter(|p| !p.is_empty() && p.len() <= 4096)
                .ok_or_else(|| BrowserError::Scope("saveAs requires a bounded path".into()))?;
            save_as(file, Path::new(target), metadata.len(), check)
        }
        "read" => {
            let offset = params.get("offset").and_then(Value::as_u64).unwrap_or(0);
            let length = params
                .get("length")
                .and_then(Value::as_u64)
                .unwrap_or(65536);
            if offset > metadata.len() || length == 0 || length > 65536 {
                return Err(BrowserError::Scope("invalid download stream range".into()));
            }
            file.seek(SeekFrom::Start(offset))
                .map_err(|_| crate::artifact::error())?;
            let mut bytes = Vec::new();
            file.take(length)
                .read_to_end(&mut bytes)
                .map_err(|_| crate::artifact::error())?;
            check()?;
            Ok(json!({"bytes":bytes,"eof":offset+bytes.len()as u64>=metadata.len()}))
        }
        _ => Err(BrowserError::Unsupported),
    }
}
fn save_as(
    file: File,
    target: &Path,
    expected: u64,
    check: impl Fn() -> Result<(), BrowserError>,
) -> Result<Value, BrowserError> {
    let parent = target
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    let temporary = parent.join(format!(".mcu-download-{}.partial", uuid::Uuid::new_v4()));
    let copied = (|| {
        let mut bytes = Vec::new();
        file.take(64 * 1024 * 1024 + 1)
            .read_to_end(&mut bytes)
            .map_err(|_| crate::artifact::error())?;
        if bytes.len() as u64 != expected {
            return Err(crate::artifact::error());
        }
        check()?;
        let mut output = OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW)
            .open(&temporary)
            .map_err(|_| crate::artifact::error())?;
        for part in bytes.chunks(65536) {
            check()?;
            output
                .write_all(part)
                .map_err(|_| crate::artifact::error())?;
        }
        output.sync_all().map_err(|_| crate::artifact::error())?;
        drop(output);
        let mut verify = OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW)
            .open(&temporary)
            .map_err(|_| crate::artifact::error())?;
        let mut at = 0;
        let mut buffer = [0u8; 65536];
        loop {
            check()?;
            let count = verify
                .read(&mut buffer)
                .map_err(|_| crate::artifact::error())?;
            if count == 0 {
                break;
            }
            if bytes.get(at..at + count) != Some(&buffer[..count]) {
                return Err(crate::artifact::error());
            }
            at += count;
        }
        if at != bytes.len() {
            return Err(crate::artifact::error());
        }
        check()?;
        // saveAs retains the legacy replacement behavior, with one atomic completed copy.
        fs::rename(&temporary, target).map_err(|_| crate::artifact::error())?;
        Ok::<_, BrowserError>(json!({"path":target,"bytes":expected}))
    })();
    let _ = fs::remove_file(temporary);
    copied
}
