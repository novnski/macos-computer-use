//! One bounded, coalescing writer. No filesystem work on the input path.
use mcu_engine::{ActivityEntry, now_ms};
use std::{
    fs::{self, OpenOptions},
    io::Write,
    os::unix::fs::OpenOptionsExt,
    path::{Path, PathBuf},
    sync::{Arc, Mutex, mpsc},
};
pub(crate) mod storage;
struct State {
    rows: Vec<ActivityEntry>,
    error: Option<String>,
    enabled: bool,
    days: u64,
    max: usize,
    writable: bool,
    cleared: u64,
}
pub struct Journal {
    root: PathBuf,
    state: Arc<Mutex<State>>,
    wake: mpsc::SyncSender<()>,
    gate: Arc<Mutex<()>>,
}
impl Journal {
    pub fn new() -> Arc<Self> {
        let root = crate::activity_settings::directory();
        let loaded = (|| {
            let _lock = storage::Lock::acquire(&root)?;
            let rows = storage::load(&root)?;
            let cleared = storage::epoch(&root)?;
            storage::prune(&root, &rows);
            Ok::<_, String>((rows, cleared))
        })();
        let (rows, cleared, error) = match loaded {
            Ok((rows, epoch)) => (rows, epoch, None),
            Err(e) => (Vec::new(), 0, Some(e)),
        };
        let state = Arc::new(Mutex::new(State {
            rows,
            error: error.clone(),
            enabled: true,
            days: 30,
            max: 5000,
            writable: error.is_none(),
            cleared,
        }));
        let (wake, receiver) = mpsc::sync_channel(1);
        let gate = Arc::new(Mutex::new(()));
        let worker_state = state.clone();
        let worker_gate = gate.clone();
        let worker_root = root.clone();
        let result = std::thread::Builder::new()
            .name("mcu-activity-journal".into())
            .spawn(move || {
                while receiver.recv().is_ok() {
                    std::thread::sleep(std::time::Duration::from_millis(50));
                    while receiver.try_recv().is_ok() {}
                    let _gate = worker_gate
                        .lock()
                        .unwrap_or_else(std::sync::PoisonError::into_inner);
                    if let Err(e) = persist(&worker_root, &worker_state) {
                        let mut state = worker_state
                            .lock()
                            .unwrap_or_else(std::sync::PoisonError::into_inner);
                        state.error = Some(e);
                        state.writable = false;
                    }
                }
            });
        if result.is_err() {
            let mut state = state
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            state.error = Some("Activity writer could not start".into());
            state.writable = false;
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
        let cutoff = now_ms()
            .saturating_sub(state.days * 86_400_000)
            .max(state.cleared);
        let max = state.max;
        state.rows = storage::merge(std::mem::take(&mut state.rows), live.to_vec(), cutoff, max);
        drop(state);
        let _ = self.wake.try_send(());
    }
    pub fn configure(&self, enabled: bool, days: u64, max: usize) {
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let days = days.clamp(1, 365);
        let max = max.clamp(1, 5000);
        if state.enabled == enabled && state.days == days && state.max == max {
            return;
        }
        state.enabled = enabled;
        state.days = days;
        state.max = max;
        drop(state);
        let _ = self.wake.try_send(());
    }
    pub fn flush(&self) -> Result<(), String> {
        let _gate = self
            .gate
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        persist(&self.root, &self.state)
    }
    pub fn reload(&self) -> Result<(), String> {
        let _gate = self
            .gate
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let _lock = storage::Lock::acquire(&self.root)?;
        let disk = storage::load(&self.root)?;
        let cleared = storage::epoch(&self.root)?;
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let cutoff = now_ms()
            .saturating_sub(state.days * 86_400_000)
            .max(cleared);
        let current = std::mem::take(&mut state.rows);
        state.rows = storage::merge(disk, current, cutoff, state.max);
        state.cleared = cleared;
        Ok(())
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
        let result = (|| {
            let _lock = storage::Lock::acquire(&self.root)?;
            let now = now_ms();
            storage::atomic(&self.root.join("clear-before"), now.to_string().as_bytes())?;
            storage::save(&self.root, &[])?;
            storage::atomic(&self.root.join("timeline.jsonl"), b"")?;
            let legacy = self.root.join("thumbnails");
            if let Ok(metadata) = legacy.symlink_metadata() {
                if metadata.file_type().is_symlink() {
                    return Err("Legacy thumbnail directory is a symlink".into());
                }
                if metadata.is_dir() {
                    for file in fs::read_dir(&legacy).map_err(|e| e.to_string())?.flatten() {
                        if file.file_name().to_string_lossy().ends_with(".jpg") {
                            fs::remove_file(file.path()).map_err(|e| e.to_string())?;
                        }
                    }
                }
            }
            let mut state = self
                .state
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            state.rows.clear();
            state.cleared = now;
            state.writable = true;
            Ok::<_, String>(())
        })();
        self.state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .error = result.err();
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
    pub fn export_to(&self, path: &Path) -> Result<(), String> {
        storage::atomic(
            path,
            &serde_json::to_vec(&storage::envelope(&self.rows())).map_err(|e| e.to_string())?,
        )
    }
    pub fn save_thumbnail(&self, id: &str, bytes: &[u8]) -> Result<(), String> {
        if bytes.len() > 256 * 1024 || !bytes.starts_with(&[0xff, 0xd8, 0xff]) {
            return Err("Thumbnail is not a bounded JPEG".into());
        }
        let name = format!("thumb-{id}.jpg");
        if !storage::safe_thumbnail(&name) {
            return Err("Invalid thumbnail identity".into());
        }
        let _gate = self
            .gate
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let _lock = storage::Lock::acquire(&self.root)?;
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if !state.enabled || !state.writable || !state.rows.iter().any(|r| r.id == id) {
            return Ok(());
        }
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW)
            .open(self.root.join(&name))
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
fn persist(root: &Path, state: &Mutex<State>) -> Result<(), String> {
    let mut state = state
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    if !state.writable {
        return Err(state
            .error
            .clone()
            .unwrap_or_else(|| "Activity storage is read-only".into()));
    }
    let _lock = storage::Lock::acquire(root)?;
    let disk = storage::load(root)?;
    let cleared = storage::epoch(root)?;
    let cutoff = now_ms()
        .saturating_sub(state.days * 86_400_000)
        .max(cleared);
    let incoming = state.rows.clone();
    let rows = storage::merge(disk, incoming, cutoff, state.max);
    storage::save(root, &rows)?;
    state.rows = rows;
    state.cleared = cleared;
    state.error = None;
    Ok(())
}
