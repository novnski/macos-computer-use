//! One coalescing writer owns the bounded metadata journal. No disk access on the action path.
use mcu_engine::{ActivityEntry, now_ms};
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    fs::{self, OpenOptions},
    io::{Read, Write},
    os::unix::fs::{DirBuilderExt, OpenOptionsExt, PermissionsExt},
    path::PathBuf,
    sync::{Arc, Mutex, mpsc},
};

struct State {
    rows: Vec<ActivityEntry>,
    error: Option<String>,
    enabled: bool,
    days: u64,
    writable: bool,
}
pub struct Journal {
    root: PathBuf,
    state: Arc<Mutex<State>>,
    wake: mpsc::SyncSender<()>,
    gate: Arc<Mutex<()>>,
}
fn envelope(rows: &[ActivityEntry]) -> Value {
    json!({"schema":1,"application":"macos-computer-use","version":env!("CARGO_PKG_VERSION"),"exportedAtMs":now_ms(),"content":"metadata-only","entries":rows})
}
fn write(root: &std::path::Path, name: &str, rows: &[ActivityEntry]) -> Result<(), String> {
    fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(root)
        .map_err(|e| e.to_string())?;
    let metadata = root.symlink_metadata().map_err(|e| e.to_string())?;
    if !metadata.is_dir() || metadata.permissions().mode() & 0o077 != 0 {
        return Err("Activity directory must be private and cannot be a symlink".into());
    }
    let temporary = root.join(format!(".{}.partial", uuid_name()));
    let path = root.join(name);
    let result = (|| {
        let data = serde_json::to_vec(&envelope(rows)).map_err(|e| e.to_string())?;
        if data.len() > 8 * 1024 * 1024 {
            return Err("Activity journal exceeds its bound".into());
        }
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW)
            .open(&temporary)
            .map_err(|e| e.to_string())?;
        file.write_all(&data)
            .and_then(|()| file.sync_all())
            .map_err(|e| e.to_string())?;
        if name == "history.json" {
            fs::rename(&temporary, &path).map_err(|e| e.to_string())
        } else {
            fs::hard_link(&temporary, &path)
                .and_then(|()| fs::remove_file(&temporary))
                .map_err(|e| e.to_string())
        }
    })();
    if result.is_err() {
        let _ = fs::remove_file(temporary);
    }
    result
}
fn uuid_name() -> String {
    format!(
        "{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos()
    )
}
impl Journal {
    pub fn new() -> Arc<Self> {
        let root = crate::activity_settings::directory();
        let mut rows = Vec::new();
        let mut error = None;
        let loaded = (|| {
            let mut file = match OpenOptions::new()
                .read(true)
                .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
                .open(root.join("history.json"))
            {
                Ok(f) => f,
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
                Err(e) => return Err(e.to_string()),
            };
            let meta = file.metadata().map_err(|e| e.to_string())?;
            if !meta.is_file() || meta.len() > 8 * 1024 * 1024 {
                return Err("Activity journal is not a bounded regular file".into());
            }
            let mut bytes = Vec::new();
            (&mut file)
                .take(8 * 1024 * 1024 + 1)
                .read_to_end(&mut bytes)
                .map_err(|e| e.to_string())?;
            let value: Value = serde_json::from_slice(&bytes).map_err(|e| e.to_string())?;
            if value["schema"] != 1 {
                return Err("Unknown activity schema".into());
            }
            let rows: Vec<ActivityEntry> =
                serde_json::from_value(value["entries"].clone()).map_err(|e| e.to_string())?;
            if rows.len() > 5000 {
                return Err("Too many activity entries".into());
            }
            Ok(Some(rows))
        })();
        match loaded {
            Ok(Some(value)) => rows = value,
            Ok(None) => {}
            Err(e) => error = Some(e),
        };
        for row in &mut rows {
            row.target = None;
            row.window_bounds = None;
            if matches!(row.state.as_str(), "waiting" | "acting") {
                row.state = "interrupted".into();
                row.delivery = "unknown".into();
            }
        }
        let state = Arc::new(Mutex::new(State {
            rows,
            writable: error.is_none(),
            error,
            enabled: true,
            days: 30,
        }));
        let (wake, receiver) = mpsc::sync_channel(1);
        let worker_state = state.clone();
        let worker_root = root.clone();
        let gate = Arc::new(Mutex::new(()));
        let worker_gate = gate.clone();
        let worker = std::thread::Builder::new()
            .name("mcu-activity-journal".into())
            .spawn(move || {
                while receiver.recv().is_ok() {
                    let _gate = worker_gate
                        .lock()
                        .unwrap_or_else(std::sync::PoisonError::into_inner);
                    let rows = {
                        let mut state = worker_state
                            .lock()
                            .unwrap_or_else(std::sync::PoisonError::into_inner);
                        if !state.writable {
                            continue;
                        }
                        let cutoff = now_ms().saturating_sub(state.days * 86_400_000);
                        state.rows.retain(|row| row.started_ms >= cutoff);
                        state.rows.clone()
                    };
                    let error = write(&worker_root, "history.json", &rows).err();
                    if error.is_none() {
                        prune_thumbnails(&worker_root, &rows);
                    }
                    worker_state
                        .lock()
                        .unwrap_or_else(std::sync::PoisonError::into_inner)
                        .error = error;
                }
            });
        if worker.is_err() {
            state
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .error = Some("Activity writer could not start".into());
        }
        Arc::new(Self {
            root,
            state,
            wake,
            gate,
        })
    }
    pub fn update(&self, live: &[ActivityEntry]) {
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if !state.enabled {
            return;
        }
        let mut rows: BTreeMap<String, ActivityEntry> = state
            .rows
            .drain(..)
            .map(|row| (row.id.clone(), row))
            .collect();
        for row in live {
            let mut row = row.clone();
            row.target = None;
            row.window_bounds = None;
            row.thumbnail = rows.get(&row.id).and_then(|old| old.thumbnail.clone());
            rows.insert(row.id.clone(), row);
        }
        let mut rows: Vec<_> = rows.into_values().collect();
        rows.sort_by_key(|row| row.started_ms);
        if rows.len() > 5000 {
            rows.drain(..rows.len() - 5000);
        }
        let cutoff = now_ms().saturating_sub(state.days * 86_400_000);
        rows.retain(|row| row.started_ms >= cutoff);
        state.rows = rows;
        drop(state);
        let _ = self.wake.try_send(());
    }
    pub fn configure(&self, enabled: bool, days: u64) {
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let days = days.clamp(1, 365);
        if state.enabled == enabled && state.days == days {
            return;
        }
        state.enabled = enabled;
        state.days = days;
        drop(state);
        let _ = self.wake.try_send(());
    }
    pub fn flush(&self) -> Result<(), String> {
        let _gate = self
            .gate
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        {
            let state = self
                .state
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if !state.writable {
                return Err(state
                    .error
                    .clone()
                    .unwrap_or("Activity history is read-only".into()));
            }
            let rows = state.rows.clone();
            drop(state);
            write(&self.root, "history.json", &rows)
        }
    }
    pub fn rows(&self) -> Vec<ActivityEntry> {
        self.state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .rows
            .clone()
    }
    pub fn error(&self) -> Option<String> {
        self.state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .error
            .clone()
    }
    pub fn clear(&self) {
        let _gate = self
            .gate
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        {
            let mut state = self
                .state
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            state.rows.clear();
            state.writable = true;
        }
        let error = write(&self.root, "history.json", &[]).err();
        if error.is_none() {
            prune_thumbnails(&self.root, &[]);
        }
        self.state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .error = error;
    }
    pub fn export(&self) -> Result<PathBuf, String> {
        let path = format!("activity-{}.json", uuid_name());
        let rows = self.rows();
        if self.root.join(&path).exists() {
            return Err("Export already exists; try again".into());
        }
        write(&self.root, &path, &rows)?;
        Ok(self.root.join(path))
    }
    pub fn storage_bytes(&self) -> u64 {
        fs::read_dir(&self.root)
            .into_iter()
            .flatten()
            .flatten()
            .filter_map(|e| e.metadata().ok())
            .filter(|m| m.is_file())
            .map(|m| m.len())
            .sum()
    }
    pub fn export_to(&self, path: &std::path::Path) -> Result<(), String> {
        let parent = path.parent().ok_or("Export needs a destination folder")?;
        let temporary = parent.join(format!(".mcu-activity-{}.partial", uuid_name()));
        let result = (|| {
            let mut file = OpenOptions::new()
                .write(true)
                .create_new(true)
                .mode(0o600)
                .custom_flags(libc::O_NOFOLLOW)
                .open(&temporary)
                .map_err(|e| e.to_string())?;
            file.write_all(
                &serde_json::to_vec(&envelope(&self.rows())).map_err(|e| e.to_string())?,
            )
            .and_then(|()| file.sync_all())
            .map_err(|e| e.to_string())?;
            fs::rename(&temporary, path).map_err(|e| e.to_string())
        })();
        if result.is_err() {
            let _ = fs::remove_file(temporary);
        }
        result
    }
    pub fn save_thumbnail(&self, id: &str, bytes: &[u8]) -> Result<(), String> {
        if bytes.len() > 256 * 1024 || !bytes.starts_with(&[0xff, 0xd8, 0xff]) {
            return Err("Thumbnail is not a bounded JPEG".into());
        }
        if id.is_empty()
            || id.len() > 80
            || !id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
        {
            return Err("Invalid thumbnail identity".into());
        }
        let _gate = self
            .gate
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if !state.enabled || !state.writable || !state.rows.iter().any(|r| r.id == id) {
            return Ok(());
        }
        let root = crate::activity_settings::secure_directory()?;
        let name = format!("thumb-{id}.jpg");
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW)
            .open(root.join(&name))
            .map_err(|e| e.to_string())?;
        file.write_all(bytes)
            .and_then(|()| file.sync_all())
            .map_err(|e| e.to_string())?;
        if let Some(row) = state.rows.iter_mut().find(|r| r.id == id) {
            row.thumbnail = Some(name);
        }
        drop(state);
        let _ = self.wake.try_send(());
        Ok(())
    }
}
fn prune_thumbnails(root: &std::path::Path, rows: &[ActivityEntry]) {
    let keep = rows
        .iter()
        .filter_map(|r| r.thumbnail.as_deref())
        .collect::<std::collections::HashSet<_>>();
    if let Ok(files) = fs::read_dir(root) {
        for file in files.flatten() {
            let name = file.file_name();
            let name = name.to_string_lossy();
            if name.starts_with("thumb-") && name.ends_with(".jpg") && !keep.contains(name.as_ref())
            {
                let _ = fs::remove_file(file.path());
            }
        }
    }
}
