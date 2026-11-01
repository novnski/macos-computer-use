//! Binary uploads are private, session-owned files. Navigation and cancellation revoke ownership.
use crate::{BrowserControl, BrowserError, BrowserSession};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    fs,
    io::Read,
    os::unix::fs::{MetadataExt, OpenOptionsExt},
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex, Weak,
        atomic::{AtomicUsize, Ordering},
    },
    time::{Instant, SystemTime, UNIX_EPOCH},
};
use tokio_util::sync::CancellationToken;
const MAX_FILE: usize = 60 * 1024 * 1024;
const MAX_SESSION: usize = 128 * 1024 * 1024;
#[derive(Default)]
pub(crate) struct UploadStore {
    records: Mutex<HashMap<String, Arc<Reservation>>>,
    bytes: AtomicUsize,
    writers: AtomicUsize,
    cleans: AtomicUsize,
    failed: Mutex<Vec<PathBuf>>,
}
struct Reservation {
    handle: String,
    resource_id: uuid::Uuid,
    bytes: usize,
    cancel: CancellationToken,
    directory: Mutex<Option<PathBuf>>,
    store: Weak<UploadStore>,
}
impl Drop for Reservation {
    fn drop(&mut self) {
        if let Some(directory) = self.directory.lock().expect("upload directory").take() {
            if let Some(store) = self.store.upgrade() {
                store.remove(directory);
            } else {
                let _ = remove_directory(&directory);
            }
        }
        if let Some(store) = self.store.upgrade() {
            store.bytes.fetch_sub(self.bytes, Ordering::AcqRel);
        }
    }
}
struct Revoke {
    store: Arc<UploadStore>,
    id: String,
    keep: bool,
}
impl Drop for Revoke {
    fn drop(&mut self) {
        if !self.keep {
            self.store.discard(&self.id, None);
        }
    }
}
struct Count<'a>(&'a AtomicUsize);
impl Drop for Count<'_> {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::AcqRel);
    }
}
struct Writer {
    store: Arc<UploadStore>,
    // Hold writer admission until this guard drops.
    _lease: crate::resources::LeaseWrite,
}
impl Drop for Writer {
    fn drop(&mut self) {
        self.store.writers.fetch_sub(1, Ordering::AcqRel);
    }
}
struct PendingFile {
    store: Arc<UploadStore>,
    directory: Option<PathBuf>,
}
impl Drop for PendingFile {
    fn drop(&mut self) {
        if let Some(path) = self.directory.take() {
            self.store.remove(path);
        }
    }
}
impl UploadStore {
    pub(crate) fn discard_ids(
        &self,
        handle: &str,
        params: &serde_json::Map<String, Value>,
    ) -> Result<Value, BrowserError> {
        if params.keys().any(|key| key != "ids") {
            return Err(BrowserError::Scope(
                "upload discard expects ids only".into(),
            ));
        }
        let ids = params
            .get("ids")
            .and_then(Value::as_array)
            .filter(|ids| ids.len() <= 64)
            .ok_or_else(|| BrowserError::Scope("upload discard requires up to64 ids".into()))?;
        let ids = ids
            .iter()
            .map(|id| {
                id.as_str()
                    .filter(|id| uuid::Uuid::parse_str(id).is_ok())
                    .map(str::to_owned)
                    .ok_or_else(|| BrowserError::Scope("invalid upload identity".into()))
            })
            .collect::<Result<Vec<_>, _>>()?;
        {
            let records = self.records.lock().expect("upload records");
            if ids.iter().any(|id| {
                records
                    .get(id)
                    .is_some_and(|record| record.handle != handle)
            }) {
                return Err(BrowserError::Scope(
                    "upload belongs to another browser handle".into(),
                ));
            }
        }
        for id in &ids {
            self.discard(id, Some(handle));
        }
        self.retry_cleanup()?;
        Ok(json!({"discarded":ids.len()}))
    }
    fn reserve(
        self: &Arc<Self>,
        id: String,
        handle: String,
        resource_id: uuid::Uuid,
        bytes: usize,
        cancel: CancellationToken,
    ) -> Result<Arc<Reservation>, BrowserError> {
        let mut records = self.records.lock().expect("upload records");
        if records.len() >= 64
            || self.bytes.load(Ordering::Acquire).saturating_add(bytes) > MAX_SESSION
            || !self.failed.lock().expect("upload failures").is_empty()
        {
            return Err(BrowserError::Busy);
        }
        self.bytes.fetch_add(bytes, Ordering::AcqRel);
        let reservation = Arc::new(Reservation {
            handle,
            resource_id,
            bytes,
            cancel,
            directory: Mutex::new(None),
            store: Arc::downgrade(self),
        });
        records.insert(id, reservation.clone());
        Ok(reservation)
    }
    fn remove(&self, directory: PathBuf) {
        self.cleans.fetch_add(1, Ordering::AcqRel);
        let _cleanup = Count(&self.cleans);
        if remove_directory(&directory).is_err() {
            self.failed.lock().expect("upload failures").push(directory);
        }
    }
    fn discard(&self, id: &str, handle: Option<&str>) {
        self.cleans.fetch_add(1, Ordering::AcqRel);
        let _cleanup = Count(&self.cleans);
        let record = {
            let mut records = self.records.lock().expect("upload records");
            if records
                .get(id)
                .is_some_and(|r| handle.is_none_or(|h| r.handle == h))
            {
                records.remove(id)
            } else {
                None
            }
        };
        if let Some(record) = record {
            record.cancel.cancel();
            if let Some(path) = record.directory.lock().expect("upload directory").take() {
                self.remove(path);
            }
        }
    }
    pub(crate) fn clear_resource(&self, id: uuid::Uuid) {
        let ids = self
            .records
            .lock()
            .expect("upload records")
            .iter()
            .filter(|(_, r)| r.resource_id == id)
            .map(|(id, _)| id.clone())
            .collect::<Vec<_>>();
        for id in ids {
            self.discard(&id, None);
        }
    }
    pub(crate) fn cancel_resource(&self, id: uuid::Uuid) {
        for record in self.records.lock().expect("upload records").values() {
            if record.resource_id == id {
                record.cancel.cancel();
            }
        }
    }
    pub(crate) fn cleanup_busy(&self) -> bool {
        self.cleans.load(Ordering::Acquire) > 0
    }
    pub(crate) fn discard_event(&self, handle: &str, ids: &[Value]) {
        for id in ids.iter().take(64).filter_map(Value::as_str) {
            self.discard(id, Some(handle));
        }
    }
    pub(crate) fn clear(&self, handle: Option<&str>) {
        let ids = self
            .records
            .lock()
            .expect("upload records")
            .iter()
            .filter(|(_, r)| handle.is_none_or(|h| r.handle == h))
            .map(|(id, _)| id.clone())
            .collect::<Vec<_>>();
        for id in ids {
            self.discard(&id, handle);
        }
    }
    pub(crate) fn cancel(&self, handle: Option<&str>) {
        for record in self.records.lock().expect("upload records").values() {
            if handle.is_none_or(|value| record.handle == value) {
                record.cancel.cancel();
            }
        }
    }
    pub(crate) fn state(&self) -> Value {
        json!({"stagedUploads":self.records.lock().expect("upload records").len(),"stagedUploadBytes":self.bytes.load(Ordering::Acquire),"uploadWriters":self.writers.load(Ordering::Acquire),"uploadCleanupTasks":self.cleans.load(Ordering::Acquire),"uploadCleanupFailed":self.failed.lock().expect("upload failures").len()})
    }
    pub(crate) fn busy(&self) -> bool {
        self.writers.load(Ordering::Acquire) > 0
            || self.cleans.load(Ordering::Acquire) > 0
            || !self.records.lock().expect("upload records").is_empty()
    }
    pub(crate) async fn wait(&self, timeout: std::time::Duration) -> Result<(), BrowserError> {
        let until = Instant::now() + timeout;
        while self.busy() {
            if Instant::now() >= until {
                return Err(BrowserError::Uncertain(
                    "staged upload cleanup is still running".into(),
                ));
            }
            tokio::time::sleep(std::time::Duration::from_millis(25)).await;
        }
        self.retry_cleanup()
    }
    pub(crate) fn retry_cleanup(&self) -> Result<(), BrowserError> {
        let paths = std::mem::take(&mut *self.failed.lock().expect("upload failures"));
        for path in paths {
            self.remove(path);
        }
        if self.failed.lock().expect("upload failures").is_empty() {
            Ok(())
        } else {
            Err(BrowserError::Uncertain(
                "staged upload cleanup is incomplete".into(),
            ))
        }
    }
}
fn remove_directory(path: &Path) -> Result<(), std::io::Error> {
    let metadata = match path.symlink_metadata() {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(e),
    };
    if !metadata.is_dir()
        || metadata.uid() != unsafe { libc::geteuid() }
        || metadata.mode() & 0o077 != 0
        || path
            .file_name()
            .and_then(|n| n.to_str())
            .is_none_or(|n| uuid::Uuid::parse_str(n).is_err())
    {
        return Err(std::io::Error::other("unproven staged upload directory"));
    }
    fs::remove_dir_all(path)
}
fn sweep_stale() -> Result<(), BrowserError> {
    let root = crate::artifact::root("uploads")?;
    for entry in fs::read_dir(root)
        .map_err(|_| crate::artifact::error())?
        .take(513)
    {
        let entry = entry.map_err(|_| crate::artifact::error())?;
        let path = entry.path();
        if path
            .file_name()
            .and_then(|s| s.to_str())
            .is_none_or(|s| uuid::Uuid::parse_str(s).is_err())
        {
            continue;
        }
        let summary = path.join("summary.json");
        let Ok(m) = summary.symlink_metadata() else {
            continue;
        };
        if !m.is_file()
            || m.uid() != unsafe { libc::geteuid() }
            || m.mode() & 0o077 != 0
            || m.len() > 8192
        {
            continue;
        }
        let Ok(file) = fs::OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW)
            .open(summary)
        else {
            continue;
        };
        let mut data = Vec::new();
        if file.take(8193).read_to_end(&mut data).is_err() || data.len() > 8192 {
            continue;
        }
        let Ok(value) = serde_json::from_slice::<Value>(&data) else {
            continue;
        };
        if value["kind"] != "upload" {
            continue;
        }
        let Some(pid) = value["ownerPid"]
            .as_i64()
            .and_then(|n| i32::try_from(n).ok())
            .filter(|n| *n > 0)
        else {
            continue;
        };
        if unsafe { libc::kill(pid, 0) } != 0
            && std::io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH)
        {
            remove_directory(&path).map_err(|_| crate::artifact::error())?;
        }
    }
    Ok(())
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Stage {
    handle: String,
    name: String,
    mime_type: Option<String>,
    last_modified: Option<i64>,
    frame: Option<Value>,
}
impl BrowserSession {
    pub async fn stage_upload(
        &self,
        args: Value,
        bytes: Vec<u8>,
        generation: u64,
        control: BrowserControl,
    ) -> Result<Value, BrowserError> {
        let args: Stage = serde_json::from_value(args)
            .map_err(|_| BrowserError::Scope("invalid upload metadata".into()))?;
        if bytes.len() > MAX_FILE
            || args.name.is_empty()
            || args.name.len() > 255
            || args.name == "."
            || args.name == ".."
            || args
                .name
                .chars()
                .any(|c| c.is_control() || "/\\".contains(c))
        {
            return Err(BrowserError::Scope(
                "upload requires a basename up to255 UTF-8 bytes and at most60 MiB".into(),
            ));
        }
        let mime = args
            .mime_type
            .unwrap_or_else(|| "application/octet-stream".into());
        if mime.len() > 256 || !mime.bytes().all(|b| (32..127).contains(&b)) {
            return Err(BrowserError::Scope("invalid upload MIME type".into()));
        }
        let modified = args.last_modified.unwrap_or_else(|| {
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_millis() as i64
        });
        if modified.unsigned_abs() > 8_640_000_000_000_000 {
            return Err(BrowserError::Scope("invalid upload lastModified".into()));
        }
        let binding = self.binding(&args.handle, generation)?;
        let id = uuid::Uuid::new_v4().to_string();
        let token = control.cancellation.child_token();
        let reservation = self.uploads.reserve(
            id.clone(),
            args.handle,
            binding.resource.recovery.lease.resource_id,
            bytes.len(),
            token.clone(),
        )?;
        let mut revoke = Revoke {
            store: self.uploads.clone(),
            id: id.clone(),
            keep: false,
        };
        let until = Instant::now() + control.deadline;
        let mut params = json!({"id":id}).as_object().expect("object").clone();
        if let Some(frame) = args.frame {
            params.insert("frame".into(), frame);
        }
        let authorized = self
            .rpc(
                &binding,
                "upload_stage",
                params,
                BrowserControl {
                    cancellation: token.clone(),
                    ..control
                },
            )
            .await?;
        if authorized["authorized"] != true {
            return Err(BrowserError::Scope(
                "upload staging authorization missing".into(),
            ));
        }
        if token.is_cancelled() {
            return Err(BrowserError::Cancelled);
        }
        let lease_write = binding.resource.begin_write()?;
        let upload_scope = binding.resource.recovery.lease.resource_id;
        let store = self.uploads.clone();
        store.writers.fetch_add(1, Ordering::AcqRel);
        let writer = Writer {
            store: store.clone(),
            _lease: lease_write,
        };
        let file_id = id.clone();
        let staged_reservation = reservation.clone();
        let value=tokio::task::spawn_blocking(move||{
            let _writer=writer;
            sweep_stale()?;
            let metadata=json!({"kind":"upload","ownerPid":std::process::id(),"name":args.name,"mimeType":mime,"lastModified":modified,"id":file_id});
            let _global_quota=crate::artifact_budget::admit(&crate::artifact::root("uploads")?,bytes.len()as u64+1024*1024)?;
            let mut value=crate::artifact::save_controlled(&format!("uploads/{upload_scope}"),&args.name,&bytes,&metadata,&token,until)?;
            let directory=Path::new(value["summaryPath"].as_str().ok_or_else(crate::artifact::error)?).parent().ok_or_else(crate::artifact::error)?.to_path_buf();
            let mut pending=PendingFile{store:store.clone(),directory:Some(directory.clone())};
            let records=store.records.lock().expect("upload records");
            if token.is_cancelled()||Instant::now()>=until||!records.get(&file_id).is_some_and(|r|Arc::ptr_eq(r,&staged_reservation)){
                return Err(BrowserError::Cancelled);
            }
            *staged_reservation.directory.lock().expect("upload directory")=Some(directory);
            pending.directory=None;
            drop(records);
            value["id"]=json!(file_id);
            Ok(value)
        }).await.map_err(|_|crate::artifact::error())??;
        if reservation.cancel.is_cancelled() {
            return Err(BrowserError::Cancelled);
        }
        revoke.keep = true;
        Ok(value)
    }
}
