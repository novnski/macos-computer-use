//! Bounded, private, locked activity files. All callers run away from native input dispatch.
use mcu_engine::ActivityEntry;
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    fs::{self, File, OpenOptions},
    io::{Read, Write},
    os::{
        fd::AsRawFd,
        unix::fs::{DirBuilderExt, OpenOptionsExt, PermissionsExt},
    },
    path::{Path, PathBuf},
};
const LIMIT: u64 = 8 * 1024 * 1024;

pub fn directory() -> PathBuf {
    let test = std::env::var("MACOS_COMPUTER_USE_E2E_VM").as_deref() == Ok("1");
    let private = std::env::var_os("MACOS_COMPUTER_USE_ENGINE_SOCKET")
        .map(PathBuf::from)
        .is_some_and(|p| p != mcu_engine::default_engine_socket());
    if (test || private)
        && let Some(path) = std::env::var_os("MACOS_COMPUTER_USE_ACTIVITY_DIR")
    {
        return path.into();
    }
    PathBuf::from(std::env::var_os("HOME").unwrap_or_default()).join(if test {
        "Library/Caches/macos-computer-use/rust-activity-e2e"
    } else {
        "Library/Application Support/macos-computer-use/activity"
    })
}
pub fn secure_directory() -> Result<PathBuf, String> {
    let root = directory();
    prepare_directory(&root)?;
    Ok(root)
}

fn prepare_directory(root: &Path) -> Result<(), String> {
    fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(root)
        .map_err(|e| e.to_string())?;
    let metadata = root.symlink_metadata().map_err(|e| e.to_string())?;
    if !metadata.is_dir() || metadata.file_type().is_symlink() {
        return Err("Activity directory cannot be a symlink".into());
    }
    fs::set_permissions(root, fs::Permissions::from_mode(0o700)).map_err(|e| e.to_string())?;
    Ok(())
}

pub struct Lock(File);
impl Lock {
    pub fn acquire(root: &Path) -> Result<Self, String> {
        prepare_directory(root)?;
        if let Ok(metadata) = root.join("thumbnails").symlink_metadata()
            && (!metadata.is_dir() || metadata.file_type().is_symlink())
        {
            return Err("Activity thumbnails must be a real private directory".into());
        }
        let file = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(root.join("timeline.lock"))
            .map_err(|e| e.to_string())?;
        if !file.metadata().map_err(|e| e.to_string())?.is_file() {
            return Err("Activity lock must be a regular file".into());
        }
        file.set_permissions(fs::Permissions::from_mode(0o600))
            .map_err(|e| e.to_string())?;
        if unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX) } != 0 {
            return Err(std::io::Error::last_os_error().to_string());
        }
        Ok(Self(file))
    }
}
impl Drop for Lock {
    fn drop(&mut self) {
        unsafe {
            libc::flock(self.0.as_raw_fd(), libc::LOCK_UN);
        }
    }
}
pub fn bytes(root: &Path, name: &str, limit: u64) -> Result<Option<Vec<u8>>, String> {
    let mut file = match OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(root.join(name))
    {
        Ok(f) => f,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e.to_string()),
    };
    let metadata = file.metadata().map_err(|e| e.to_string())?;
    if !metadata.is_file() || metadata.len() > limit {
        return Err("Activity data is not a bounded regular file".into());
    }
    file.set_permissions(fs::Permissions::from_mode(0o600))
        .map_err(|e| e.to_string())?;
    let mut bytes = Vec::new();
    (&mut file)
        .take(limit + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| e.to_string())?;
    if bytes.len() as u64 > limit {
        return Err("Activity data exceeds its bound".into());
    }
    Ok(Some(bytes))
}
pub fn epoch(root: &Path) -> Result<u64, String> {
    match bytes(root, "clear-before", 32)? {
        Some(data) => String::from_utf8(data)
            .map_err(|e| e.to_string())?
            .parse::<u64>()
            .map_err(|e| e.to_string()),
        None => Ok(0),
    }
}
pub fn load(root: &Path) -> Result<Vec<ActivityEntry>, String> {
    let Some(data) = bytes(root, "history.json", LIMIT)? else {
        return legacy(root);
    };
    let value: Value = serde_json::from_slice(&data)
        .map_err(|_| "Activity history is corrupt; existing data was preserved".to_owned())?;
    if value["schema"] != 1 {
        return Err("Unknown activity schema".into());
    }
    let mut rows: Vec<ActivityEntry> =
        serde_json::from_value(value["entries"].clone()).map_err(|e| e.to_string())?;
    if rows.len() > 5000 {
        return Err("Too many activity entries".into());
    }
    sanitize(&mut rows);
    Ok(rows)
}
fn legacy(root: &Path) -> Result<Vec<ActivityEntry>, String> {
    let Some(data) = bytes(root, "timeline.jsonl", LIMIT)? else {
        return Ok(Vec::new());
    };
    let mut rows = Vec::new();
    for line in data.split(|b| *b == b'\n') {
        let Ok(v) = serde_json::from_slice::<Value>(line) else {
            continue;
        };
        let Some(id) = v["id"].as_str().filter(|s| s.len() <= 80) else {
            continue;
        };
        let Some(t) = v["t"].as_f64().filter(|v| v.is_finite() && *v >= 0.) else {
            continue;
        };
        let clean = |key: &str, max| {
            v[key].as_str().map(|s| {
                s.chars()
                    .filter(|c| !c.is_control())
                    .take(max)
                    .collect::<String>()
            })
        };
        rows.push(ActivityEntry {
            id: id.into(),
            session: clean("session", 160).unwrap_or_default(),
            client: clean("client", 80).unwrap_or_else(|| "MCP client".into()),
            summary: clean("summary", 200),
            operation: clean("operation", 120).unwrap_or_else(|| "action".into()),
            state: if matches!(v["outcome"].as_str(), Some("success" | "ok")) {
                "finished"
            } else {
                "failed"
            }
            .into(),
            started_ms: t as u64,
            duration_ms: v["durationMs"].as_u64().unwrap_or(0),
            app_pid: v["pid"].as_i64().and_then(|n| i32::try_from(n).ok()),
            app_name: clean("app", 120),
            target_key: clean("bundleId", 255),
            target: None,
            window_bounds: None,
            delivery: "legacy_recorded".into(),
            error_code: clean("error", 80),
            thumbnail: if v["thumbnail"] == true {
                let name = format!("thumbnails/{id}.jpg");
                (safe_thumbnail(&name)
                    && root
                        .join(&name)
                        .symlink_metadata()
                        .is_ok_and(|m| m.is_file() && !m.file_type().is_symlink()))
                .then_some(name)
            } else {
                None
            },
            effect: clean("effect", 40),
            window_id: None,
        });
    }
    if rows.len() > 5000 {
        rows.drain(..rows.len() - 5000);
    }
    Ok(rows)
}
fn sanitize(rows: &mut [ActivityEntry]) {
    for row in rows {
        row.target = None;
        row.window_bounds = None;
        row.window_id = None;
        if row.thumbnail.as_ref().is_some_and(|s| !safe_thumbnail(s)) {
            row.thumbnail = None;
        }
        if matches!(row.state.as_str(), "waiting" | "acting") {
            row.state = "interrupted".into();
            row.delivery = "unknown".into();
        }
    }
}
pub fn safe_thumbnail(name: &str) -> bool {
    let file = if let Some(file) = name.strip_prefix("thumbnails/") {
        file
    } else if name.starts_with("thumb-") {
        name
    } else {
        return false;
    };
    file.ends_with(".jpg")
        && name.len() <= 96
        && file
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'.')
}
pub fn thumbnail_directory(root: &Path) -> Result<(), String> {
    let path = root.join("thumbnails");
    match fs::create_dir(&path) {
        Ok(()) => {}
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {}
        Err(error) => return Err(error.to_string()),
    }
    let meta = path.symlink_metadata().map_err(|e| e.to_string())?;
    if !meta.is_dir() || meta.file_type().is_symlink() {
        return Err("Thumbnail directory cannot be a symlink".into());
    }
    fs::set_permissions(path, fs::Permissions::from_mode(0o700)).map_err(|e| e.to_string())
}
pub fn merge(
    existing: Vec<ActivityEntry>,
    incoming: Vec<ActivityEntry>,
    cutoff: u64,
    max: usize,
) -> Vec<ActivityEntry> {
    let mut rows: BTreeMap<_, _> = existing
        .into_iter()
        .filter(|r| r.started_ms >= cutoff)
        .map(|r| (r.id.clone(), r))
        .collect();
    for mut row in incoming.into_iter().filter(|r| r.started_ms >= cutoff) {
        if row.thumbnail.is_none() {
            row.thumbnail = rows.get(&row.id).and_then(|r| r.thumbnail.clone());
        }
        row.target = None;
        row.window_bounds = None;
        rows.insert(row.id.clone(), row);
    }
    let mut rows: Vec<_> = rows.into_values().collect();
    rows.sort_by_key(|r| r.started_ms);
    if rows.len() > max {
        rows.drain(..rows.len() - max);
    }
    rows
}
pub fn envelope(rows: &[ActivityEntry]) -> Value {
    json!({"schema":1,"application":"macos-computer-use","version":env!("CARGO_PKG_VERSION"),"exportedAtMs":mcu_engine::now_ms(),"content":"metadata; optional redacted thumbnails","entries":rows})
}
pub fn atomic(path: &Path, data: &[u8]) -> Result<(), String> {
    let parent = path.parent().ok_or("Missing destination directory")?;
    let temporary = parent.join(format!(
        ".mcu-{}-{}.partial",
        std::process::id(),
        mcu_engine::now_ms()
    ));
    let result = (|| {
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW)
            .open(&temporary)
            .map_err(|e| e.to_string())?;
        file.set_permissions(fs::Permissions::from_mode(0o600))
            .map_err(|e| e.to_string())?;
        file.write_all(data)
            .and_then(|()| file.sync_all())
            .map_err(|e| e.to_string())?;
        fs::rename(&temporary, path).map_err(|e| e.to_string())
    })();
    if result.is_err() {
        let _ = fs::remove_file(temporary);
    }
    result
}
pub fn save(root: &Path, rows: &[ActivityEntry]) -> Result<(), String> {
    let data = serde_json::to_vec(&envelope(rows)).map_err(|e| e.to_string())?;
    if data.len() as u64 > LIMIT {
        return Err("Activity journal exceeds its bound".into());
    }
    atomic(&root.join("history.json"), &data)?;
    let mut legacy = Vec::new();
    for row in rows {
        let mut value = mcu_engine::activity_entry_json(row);
        if row.thumbnail.is_some() {
            value["thumbnail"] = json!(true);
        }
        serde_json::to_writer(&mut legacy, &value).map_err(|e| e.to_string())?;
        legacy.push(b'\n');
    }
    atomic(&root.join("timeline.jsonl"), &legacy)?;
    prune(root, rows);
    Ok(())
}
pub fn prune(root: &Path, rows: &[ActivityEntry]) {
    let keep = rows
        .iter()
        .filter_map(|r| r.thumbnail.as_deref())
        .collect::<std::collections::HashSet<_>>();
    if let Ok(files) = fs::read_dir(root) {
        for file in files.flatten() {
            let name = file.file_name();
            let name = name.to_string_lossy();
            if safe_thumbnail(&name) && !keep.contains(name.as_ref()) {
                let _ = fs::remove_file(file.path());
            }
        }
    }
    let directory = root.join("thumbnails");
    if directory
        .symlink_metadata()
        .is_ok_and(|m| m.is_dir() && !m.file_type().is_symlink())
        && let Ok(files) = fs::read_dir(directory)
    {
        for file in files.flatten() {
            let name = format!("thumbnails/{}", file.file_name().to_string_lossy());
            if safe_thumbnail(&name) && !keep.contains(name.as_str()) {
                let _ = fs::remove_file(file.path());
            }
        }
    }
}
