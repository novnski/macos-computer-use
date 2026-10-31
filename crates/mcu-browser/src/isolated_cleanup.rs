//! Cleanup ownership stays visible until verified profile deletion finishes.
use crate::BrowserError;
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::{
        Mutex, OnceLock,
        atomic::{AtomicUsize, Ordering},
    },
    time::{Duration, Instant},
};
#[derive(Clone, Copy, PartialEq)]
enum Phase {
    Owned,
    Cleaning,
    Failed,
}
static ENTRIES: OnceLock<Mutex<HashMap<PathBuf, Phase>>> = OnceLock::new();
static LAUNCHES: AtomicUsize = AtomicUsize::new(0);
fn entries() -> &'static Mutex<HashMap<PathBuf, Phase>> {
    ENTRIES.get_or_init(|| Mutex::new(HashMap::new()))
}
pub(crate) struct Launch;
impl Launch {
    pub(crate) fn begin() -> Self {
        LAUNCHES.fetch_add(1, Ordering::AcqRel);
        Self
    }
}
impl Drop for Launch {
    fn drop(&mut self) {
        LAUNCHES.fetch_sub(1, Ordering::AcqRel);
    }
}
pub(crate) fn owned(path: &Path) {
    entries()
        .lock()
        .expect("isolated cleanup")
        .insert(path.to_path_buf(), Phase::Owned);
}
pub(crate) fn schedule(path: PathBuf, task: String) {
    {
        let mut state = entries().lock().expect("isolated cleanup");
        if state.get(&path) == Some(&Phase::Cleaning) {
            return;
        }
        state.insert(path.clone(), Phase::Cleaning);
    }
    let failed_path = path.clone();
    if std::thread::Builder::new()
        .name("browser-profile-cleanup".into())
        .spawn(move || {
            let absent = path
                .symlink_metadata()
                .is_err_and(|error| error.kind() == std::io::ErrorKind::NotFound);
            let done = crate::isolated::cleanup(&path, Some(&task)) || absent;
            let mut state = entries().lock().expect("isolated cleanup");
            if done {
                state.remove(&path);
            } else {
                state.insert(path, Phase::Failed);
            }
        })
        .is_err()
    {
        entries()
            .lock()
            .expect("isolated cleanup")
            .insert(failed_path, Phase::Failed);
    }
}
pub(crate) fn state() -> Value {
    let state = entries().lock().expect("isolated cleanup");
    json!({"isolatedProfiles":state.values().filter(|p|**p==Phase::Owned).count(),"cleanupInFlight":state.values().filter(|p|**p==Phase::Cleaning).count(),"cleanupFailed":state.values().filter(|p|**p==Phase::Failed).count(),"isolatedLaunches":LAUNCHES.load(Ordering::Acquire)})
}
pub(crate) async fn wait(path: Option<&Path>, timeout: Duration) -> Result<(), BrowserError> {
    let until = Instant::now() + timeout;
    loop {
        let status = {
            let state = entries().lock().expect("isolated cleanup");
            if let Some(path) = path {
                state.get(path).copied()
            } else if state.values().any(|p| *p == Phase::Failed) {
                Some(Phase::Failed)
            } else if state.values().any(|p| *p == Phase::Cleaning) {
                Some(Phase::Cleaning)
            } else if state.values().any(|p| *p == Phase::Owned) {
                Some(Phase::Owned)
            } else {
                None
            }
        };
        if status == Some(Phase::Failed) {
            return Err(BrowserError::Uncertain(
                "isolated profile cleanup failed; ownership remains live".into(),
            ));
        }
        if status.is_none() && LAUNCHES.load(Ordering::Acquire) == 0 {
            return Ok(());
        }
        if Instant::now() >= until {
            return Err(BrowserError::Uncertain(
                "isolated profile cleanup is still running".into(),
            ));
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
}

pub(crate) fn is_owned(path: &Path) -> bool {
    entries().lock().expect("isolated cleanup").get(path) == Some(&Phase::Owned)
}

pub(crate) fn externally_started(path: &Path) {
    entries()
        .lock()
        .expect("isolated cleanup")
        .insert(path.to_path_buf(), Phase::Cleaning);
}
pub(crate) fn externally_finished(path: &Path) {
    entries().lock().expect("isolated cleanup").remove(path);
}
