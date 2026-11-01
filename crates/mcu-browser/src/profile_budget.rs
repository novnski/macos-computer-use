//! Sampled storage guard for managed Chrome profiles. Symlinks are never followed.
use std::{
    fs,
    path::{Path, PathBuf},
    sync::atomic::{AtomicUsize, Ordering},
    time::{Duration, Instant},
};
static MONITORS: AtomicUsize = AtomicUsize::new(0);
pub(crate) fn monitors() -> usize {
    MONITORS.load(Ordering::Acquire)
}
struct Guard;
impl Drop for Guard {
    fn drop(&mut self) {
        MONITORS.fetch_sub(1, Ordering::AcqRel);
    }
}
fn within_budget(path: &Path) -> bool {
    let mut pending = vec![path.to_path_buf()];
    let mut bytes = 0u64;
    let mut count = 0;
    let started = Instant::now();
    while let Some(path) = pending.pop() {
        let entries = match fs::read_dir(path) {
            Ok(e) => e,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
            Err(_) => return false,
        };
        for entry in entries {
            let Ok(entry) = entry else {
                return false;
            };
            count += 1;
            if count > 16384 || started.elapsed() > Duration::from_millis(250) {
                return false;
            }
            let m = match entry.path().symlink_metadata() {
                Ok(m) => m,
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
                Err(_) => return false,
            };
            if m.is_dir() {
                pending.push(entry.path());
            } else if m.is_file() {
                bytes = bytes.saturating_add(m.len());
                if bytes > 512 * 1024 * 1024 {
                    return false;
                }
            }
        }
    }
    true
}
pub(crate) fn start(path: PathBuf, task: String) {
    MONITORS.fetch_add(1, Ordering::AcqRel);
    let guard = Guard;
    let fail_path = path.clone();
    let fail_task = task.clone();
    if std::thread::Builder::new()
        .name("browser-profile-storage".into())
        .spawn(move || {
            let _guard = guard;
            loop {
                std::thread::sleep(Duration::from_millis(500));
                if !crate::isolated_cleanup::is_owned(&path) {
                    break;
                }
                if !within_budget(&path) {
                    crate::isolated_cleanup::schedule(path, task);
                    break;
                }
            }
        })
        .is_err()
    {
        crate::isolated_cleanup::schedule(fail_path, fail_task);
    }
}
