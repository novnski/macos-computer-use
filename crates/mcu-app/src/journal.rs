//! One bounded, coalescing writer. No filesystem work on the input path.
use crate::activity_store;
use mcu_engine::{ActivityEntry, now_ms};
use std::{
    collections::BTreeMap,
    fs::{self, OpenOptions},
    hash::{Hash, Hasher},
    io::Write,
    os::unix::fs::{MetadataExt, OpenOptionsExt},
    path::{Path, PathBuf},
    sync::{Arc, Mutex, mpsc},
};
struct State {
    rows: Vec<ActivityEntry>,
    error: Option<String>,
    enabled: bool,
    days: u64,
    max: usize,
    writable: bool,
    cleared: u64,
    thumbnails: bool,
    thumbnails_configured: bool,
    thumbnail_purge: bool,
    thumbnail_since: u64,
    thumbnail_attempts: u64,
    thumbnail_error: Option<String>,
    seen: BTreeMap<String, u64>,
    initialized: bool,
    record_since: u64,
}
pub struct Journal {
    root: PathBuf,
    state: Arc<Mutex<State>>,
    wake: mpsc::SyncSender<()>,
    gate: Arc<Mutex<()>>,
}
impl Journal {
    pub fn new(engine: mcu_engine::LocalEngine) -> Arc<Self> {
        let root = crate::activity_store::directory();
        let loaded = (|| {
            let _lock = activity_store::Lock::acquire(&root)?;
            let rows = activity_store::load(&root)?;
            let cleared = activity_store::epoch(&root)?;
            activity_store::prune(&root, &rows);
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
            thumbnails: false,
            thumbnails_configured: false,
            thumbnail_purge: false,
            thumbnail_since: 0,
            thumbnail_attempts: 0,
            thumbnail_error: None,
            seen: BTreeMap::new(),
            initialized: false,
            record_since: 0,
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
                    if !worker_state
                        .lock()
                        .unwrap_or_else(std::sync::PoisonError::into_inner)
                        .writable
                    {
                        continue;
                    }
                    if let Err(e) = persist(&worker_root, &worker_state) {
                        let mut state = worker_state
                            .lock()
                            .unwrap_or_else(std::sync::PoisonError::into_inner);
                        state.error = Some(e);
                        state.writable = false;
                    }
                    engine.refresh_presentation();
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
        let mut changed = !state.initialized;
        state.initialized = true;
        for row in live {
            let signature = signature(row);
            if state.seen.insert(row.id.clone(), signature) != Some(signature) {
                changed = true;
            }
        }
        let keep = live
            .iter()
            .map(|r| r.id.as_str())
            .collect::<std::collections::HashSet<_>>();
        state.seen.retain(|id, _| keep.contains(id.as_str()));
        if !state.enabled || !changed {
            return;
        }
        let cutoff = now_ms()
            .saturating_sub(state.days * 86_400_000)
            .max(state.cleared);
        let max = state.max;
        let incoming = live
            .iter()
            .filter(|r| r.started_ms >= state.record_since)
            .cloned()
            .collect();
        state.rows = activity_store::merge(std::mem::take(&mut state.rows), incoming, cutoff, max);
        drop(state);
        let _ = self.wake.try_send(());
    }
    pub fn configure(&self, enabled: bool, days: u64, max: usize, thumbnails: bool) {
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let days = days.clamp(1, 365);
        let max = max.clamp(1, 5000);
        if state.thumbnails_configured
            && state.enabled == enabled
            && state.days == days
            && state.max == max
            && state.thumbnails == thumbnails
        {
            return;
        }
        if !state.enabled && enabled {
            state.record_since = now_ms();
        }
        if !thumbnails && (!state.thumbnails_configured || state.thumbnails) {
            state.thumbnail_purge = true;
            strip_thumbnails(&mut state.rows);
        }
        if enabled && thumbnails && (!state.enabled || !state.thumbnails) {
            // The next millisecond is fail-closed for an action started in the same tick
            // as opt-in, whose order cannot be established from millisecond timestamps.
            state.thumbnail_since = now_ms().saturating_add(1);
            state.thumbnail_attempts = 0;
            state.thumbnail_error = None;
        }
        state.enabled = enabled;
        state.days = days;
        state.max = max;
        state.thumbnails = thumbnails;
        state.thumbnails_configured = true;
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
        let _lock = activity_store::Lock::acquire(&self.root)?;
        let disk = activity_store::load(&self.root)?;
        let cleared = activity_store::epoch(&self.root)?;
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let cutoff = now_ms()
            .saturating_sub(state.days * 86_400_000)
            .max(cleared);
        let current = std::mem::take(&mut state.rows);
        state.rows = activity_store::merge(disk, current, cutoff, state.max);
        if state.thumbnail_purge || !state.thumbnails {
            strip_thumbnails(&mut state.rows);
        }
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
    pub fn count(&self) -> usize {
        self.state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .rows
            .len()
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
            let _lock = activity_store::Lock::acquire(&self.root)?;
            let now = now_ms();
            activity_store::atomic(&self.root.join("clear-before"), now.to_string().as_bytes())?;
            activity_store::save(&self.root, &[])?;
            activity_store::atomic(&self.root.join("timeline.jsonl"), b"")?;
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
    pub fn export_rows(&self, path: &Path, rows: &[ActivityEntry]) -> Result<(), String> {
        let state = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let document = serde_json::json!({"format":"macos-computer-use.activity/1","exportedAt":mcu_engine::activity_timestamp(now_ms()),"retention":{"maxEntries":state.max,"maxAgeDays":state.days},"entries":rows.iter().map(mcu_engine::activity_entry_json).collect::<Vec<_>>()});
        drop(state);
        activity_store::atomic(
            path,
            &serde_json::to_vec_pretty(&document).map_err(|e| e.to_string())?,
        )
    }
    pub fn save_thumbnail_checked(
        &self,
        id: &str,
        bytes: &[u8],
        validate: impl Fn() -> Result<(), String>,
    ) -> Result<(), String> {
        validate()?;
        if bytes.len() > 256 * 1024 || !bytes.starts_with(&[0xff, 0xd8, 0xff]) {
            return Err("Thumbnail is not a bounded JPEG".into());
        }
        let name = format!("thumbnails/{id}.jpg");
        if !activity_store::safe_thumbnail(&name) {
            return Err("Invalid thumbnail identity".into());
        }
        let _gate = self
            .gate
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let _lock = activity_store::Lock::acquire(&self.root)?;
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if !state.enabled
            || !state.thumbnails
            || !state.writable
            || !state
                .rows
                .iter()
                .any(|r| r.id == id && r.started_ms >= state.thumbnail_since)
        {
            return Ok(());
        }
        // An off→on transition may race the queued writer. Remove the prior references and
        // files before adding a new image, so re-enabling cannot revive opted-out thumbnails.
        if state.thumbnail_purge {
            let disk = activity_store::load(&self.root)?;
            let cutoff = now_ms()
                .saturating_sub(state.days * 86_400_000)
                .max(activity_store::epoch(&self.root)?);
            let mut rows = activity_store::merge(disk, state.rows.clone(), cutoff, state.max);
            strip_thumbnails(&mut rows);
            activity_store::save(&self.root, &rows)?;
            state.rows = rows;
            state.thumbnail_purge = false;
        }
        activity_store::thumbnail_directory(&self.root)?;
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
        let created = file.metadata().map_err(|error| error.to_string())?;
        let validation = validate();
        let linked =
            fs::symlink_metadata(self.root.join(&name)).map_err(|error| error.to_string())?;
        let same = linked.is_file()
            && linked.dev() == created.dev()
            && linked.ino() == created.ino()
            && linked.len() == bytes.len() as u64;
        if !same {
            return Err("Thumbnail file identity changed before publication".into());
        }
        if let Err(error) = validation {
            drop(file);
            fs::remove_file(self.root.join(&name))
                .map_err(|cleanup| format!("{error}; thumbnail cleanup failed: {cleanup}"))?;
            return Err(error);
        }
        if let Some(row) = state.rows.iter_mut().find(|r| r.id == id) {
            row.thumbnail = Some(name);
        }
        let disk = activity_store::load(&self.root)?;
        let cutoff = now_ms()
            .saturating_sub(state.days * 86_400_000)
            .max(activity_store::epoch(&self.root)?);
        let rows = activity_store::merge(disk, state.rows.clone(), cutoff, state.max);
        activity_store::save(&self.root, &rows)?;
        state.rows = rows;
        Ok(())
    }
    pub fn thumbnail_since(&self) -> Option<u64> {
        let state = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        (state.enabled && state.thumbnails && state.writable).then_some(state.thumbnail_since)
    }
    pub fn note_thumbnail_attempt(&self, started_ms: u64) {
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if state.enabled && state.thumbnails && started_ms >= state.thumbnail_since {
            state.thumbnail_attempts = state.thumbnail_attempts.saturating_add(1);
        }
    }
    pub fn note_thumbnail_result(&self, started_ms: u64, code: Option<&str>) {
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if state.enabled && state.thumbnails && started_ms >= state.thumbnail_since {
            state.thumbnail_error = code.map(str::to_owned);
        }
    }
    pub fn thumbnail_status(&self) -> (u64, Option<String>) {
        let state = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        (state.thumbnail_attempts, state.thumbnail_error.clone())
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
    let _lock = activity_store::Lock::acquire(root)?;
    let disk = activity_store::load(root)?;
    let cleared = activity_store::epoch(root)?;
    let cutoff = now_ms()
        .saturating_sub(state.days * 86_400_000)
        .max(cleared);
    let incoming = state.rows.clone();
    let mut rows = activity_store::merge(disk, incoming, cutoff, state.max);
    if state.thumbnail_purge || !state.thumbnails {
        strip_thumbnails(&mut rows);
    }
    activity_store::save(root, &rows)?;
    state.rows = rows;
    state.thumbnail_purge = false;
    state.cleared = cleared;
    state.error = None;
    Ok(())
}
fn strip_thumbnails(rows: &mut [ActivityEntry]) {
    for row in rows {
        row.thumbnail = None;
    }
}
fn signature(row: &ActivityEntry) -> u64 {
    let mut hash = std::hash::DefaultHasher::new();
    let duration = if row.operation == "recording"
        && matches!(row.state.as_str(), "starting" | "recording" | "finishing")
    {
        row.duration_ms / 1000
    } else {
        row.duration_ms
    };
    (
        &row.state,
        duration,
        &row.delivery,
        &row.error_code,
        &row.app_pid,
        &row.app_name,
        &row.target_key,
        &row.client,
        &row.summary,
        &row.effect,
    )
        .hash(&mut hash);
    hash.finish()
}
