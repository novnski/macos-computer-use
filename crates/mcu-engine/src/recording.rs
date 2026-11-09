//! Bounded, session-owned video. Every encoded frame passes the still-capture privacy gate.
use crate::{
    AppTarget, CaptureOptions, EngineError, LocalEngine, RequestControl, RunningApplication,
};
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RecordingOptions {
    pub target: AppTarget,
    pub window_id: Option<u32>,
    pub fps: u8,
    pub max_duration_seconds: u16,
    pub max_bytes: u64,
    pub audio: bool,
    pub engine: String,
    /// The trusted transport supplies its own process ID, never a model argument.
    pub owner_pid: u32,
    #[serde(default)]
    pub directory: Option<String>,
    #[serde(default)]
    pub label: Option<String>,
    #[serde(default)]
    pub max_duration_ms: Option<u64>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecordingStatus {
    pub recording_id: String,
    pub state: String,
    pub app: RunningApplication,
    pub window_id: u32,
    pub fps: u8,
    pub audio: bool,
    pub engine: String,
    pub started_at: String,
    pub frames: u64,
    pub redacted_frames: u64,
    pub max_redactions: usize,
    pub pixel_width: u32,
    pub pixel_height: u32,
    pub max_duration_seconds: u16,
    pub max_duration_ms: u64,
    pub max_bytes: u64,
    pub stop_reason: Option<String>,
    pub error_code: Option<String>,
    /// Absent until a fully finalized, private MP4 passes its byte bound.
    pub path: Option<String>,
    /// Where a successful finalization links the file; `path` stays null until that happens.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub final_path: Option<String>,
    pub bytes: u64,
    pub duration_seconds: f64,
}

struct Entry {
    owner: String,
    status: Mutex<RecordingStatus>,
    stop: Mutex<Option<&'static str>>,
    /// Explicit operator Stop permits cleanup of already validated frames, never more capture.
    operator_stop: std::sync::atomic::AtomicBool,
    control: RequestControl,
    settled: std::sync::atomic::AtomicBool,
}

pub(crate) struct RecordingRegistry {
    entries: Mutex<HashMap<String, Arc<Entry>>>,
}
fn failure(code: &str, message: &str) -> EngineError {
    EngineError::Remote {
        code: code.into(),
        message: message.into(),
        outcome: mcu_protocol::Outcome::Refused,
    }
}
fn pending(code: &str, operation: &str) -> EngineError {
    EngineError::Remote {
        code: code.into(),
        message: format!(
            "{operation} was admitted; inspect this session's recording status before deciding what happened; do not replay start"
        ),
        outcome: mcu_protocol::Outcome::Unknown,
    }
}

#[cfg(target_os = "macos")]
fn control_interruption(error: &EngineError) -> bool {
    matches!(
        error,
        EngineError::CaptureCancelled
            | EngineError::CaptureTimeout
            | EngineError::CancelledBeforeDispatch
            | EngineError::CancelledAfterDispatch
            | EngineError::TimeoutBeforeDispatch
            | EngineError::TimeoutAfterDispatch
    )
}
#[cfg(target_os = "macos")]
fn operator_stop_interruption(error: &EngineError) -> bool {
    control_interruption(error)
        || matches!(
            error,
            EngineError::OperatorPaused | EngineError::AppStoppedByUser
        )
}
impl RecordingRegistry {
    pub fn new() -> Self {
        #[cfg(target_os = "macos")]
        let _ = files::recover();
        Self {
            entries: Mutex::new(HashMap::new()),
        }
    }
    /// Latch operator termination before native cancellation. A later Stop cannot reauthorize
    /// an earlier Pause, caller cancellation, or already installed stop cause.
    pub(crate) fn mark_operator_stop(&self, command: &crate::OperatorCommand) {
        let (target, reason, explicit_stop) = match command {
            crate::OperatorCommand::Pause => (None, "operator_paused", false),
            crate::OperatorCommand::StopAll => (None, "operator_stop", true),
            crate::OperatorCommand::StopTarget { key, .. } => {
                (Some(key.as_str()), "app_stopped_by_user", true)
            }
            _ => return,
        };
        let entries = self
            .entries
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .values()
            .cloned()
            .collect::<Vec<_>>();
        for entry in entries {
            if entry.settled.load(std::sync::atomic::Ordering::Acquire) {
                continue;
            }
            let status = entry
                .status
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .clone();
            if !matches!(
                status.state.as_str(),
                "starting" | "recording" | "finishing"
            ) {
                continue;
            }
            if let Some(target) = target {
                #[cfg(target_os = "macos")]
                let key = crate::native::target_key(&status.app);
                #[cfg(not(target_os = "macos"))]
                let key = status.app.bundle_id;
                if key.as_deref() != Some(target) {
                    continue;
                }
            }
            let mut stop = entry
                .stop
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if stop.is_some() || !entry.control.cancel_if_live() {
                continue;
            }
            *stop = Some(reason);
            // Store while holding the cause lock. A writer woken by cancellation must pass
            // that lock before finalization, so it cannot observe a new cause without its flag.
            entry
                .operator_stop
                .store(explicit_stop, std::sync::atomic::Ordering::Release);
        }
    }
    pub(crate) fn has_active(&self) -> bool {
        match self.entries.try_lock() {
            Ok(entries) => entries
                .values()
                .any(|entry| !entry.settled.load(std::sync::atomic::Ordering::Acquire)),
            Err(_) => true,
        }
    }
    /// Copy live recording presence without retaining any registry or writer lock in the UI.
    /// Completion/cancellation are authoritative here, so history updates cannot resurrect a task.
    pub(crate) fn operator_snapshot(&self) -> Vec<(String, RecordingStatus)> {
        let entries = self
            .entries
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .values()
            .cloned()
            .collect::<Vec<_>>();
        let mut recordings = Vec::new();
        for entry in entries {
            if entry.settled.load(std::sync::atomic::Ordering::Acquire)
                || entry.control.check_live_before_dispatch().is_err()
                || entry
                    .stop
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner)
                    .is_some()
            {
                continue;
            }
            let status = entry
                .status
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .clone();
            if matches!(
                status.state.as_str(),
                "starting" | "recording" | "finishing"
            ) {
                recordings.push((entry.owner.clone(), status));
            }
        }
        recordings.sort_by(|left, right| {
            left.1
                .started_at
                .cmp(&right.1.started_at)
                .then_with(|| left.1.recording_id.cmp(&right.1.recording_id))
        });
        // The admission limit is four active recordings across the whole engine.
        recordings.truncate(4);
        recordings
    }
    pub(crate) fn session_cleanup_ready(&self, session: &str) -> bool {
        self.entries
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .values()
            .filter(|entry| entry.owner == session)
            .all(|entry| entry.settled.load(std::sync::atomic::Ordering::Acquire))
    }
    /// Cancel this session's recordings for a closed session. The first cause wins: a clean
    /// disconnect is recorded before its owner process can exit, and a later owner exit (or the
    /// asynchronous cleanup that follows either) never rewrites it.
    /// Graceful engine shutdown: stop every active recording through the ordinary stop path, so
    /// the same finalization and publication checks apply, and wait at most `timeout`. Anything
    /// still running keeps the crash contract: a private partial that the next launch removes.
    pub(crate) fn finish_all(&self, reason: &'static str, timeout: Duration) -> bool {
        let entries = self
            .entries
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .values()
            .filter(|entry| !entry.settled.load(std::sync::atomic::Ordering::Acquire))
            .cloned()
            .collect::<Vec<_>>();
        for entry in &entries {
            entry
                .stop
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .get_or_insert(reason);
            entry.control.cancel();
        }
        let deadline = Instant::now() + timeout;
        loop {
            if entries
                .iter()
                .all(|entry| entry.settled.load(std::sync::atomic::Ordering::Acquire))
            {
                return true;
            }
            if Instant::now() >= deadline {
                return false;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
    }
    pub(crate) fn cancel_session(&self, session: &str, reason: &'static str) {
        let entries = self
            .entries
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .values()
            .filter(|entry| entry.owner == session)
            .cloned()
            .collect::<Vec<_>>();
        for entry in entries {
            entry
                .stop
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .get_or_insert(reason);
            entry.control.cancel();
        }
    }
    fn entry(&self, id: &str, control: &RequestControl) -> Result<Arc<Entry>, EngineError> {
        self.entries
            .lock()
            .unwrap()
            .get(id)
            .filter(|entry| entry.owner == control.session_id())
            .cloned()
            .ok_or_else(|| {
                failure(
                    "recording_not_found",
                    "No recording with this ID belongs to this session",
                )
            })
    }
    pub fn list(&self, control: &RequestControl) -> Vec<RecordingStatus> {
        let entries = self
            .entries
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .values()
            .filter(|entry| entry.owner == control.session_id())
            .cloned()
            .collect::<Vec<_>>();
        let mut result = entries
            .into_iter()
            .map(|entry| {
                entry
                    .status
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner)
                    .clone()
            })
            .collect::<Vec<_>>();
        result.sort_by(|a, b| a.started_at.cmp(&b.started_at));
        result
    }
    pub fn stop_all(&self, control: &RequestControl) -> Result<Vec<RecordingStatus>, EngineError> {
        control.check_before_dispatch()?;
        let entries = self
            .entries
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .values()
            .filter(|entry| {
                entry.owner == control.session_id()
                    && !entry.settled.load(std::sync::atomic::Ordering::Acquire)
            })
            .cloned()
            .collect::<Vec<_>>();
        for entry in &entries {
            entry
                .stop
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .get_or_insert("requested");
            entry.control.cancel();
        }
        let deadline = Instant::now() + Duration::from_secs(12);
        while entries
            .iter()
            .any(|entry| !entry.settled.load(std::sync::atomic::Ordering::Acquire))
        {
            if control.check_before_dispatch().is_err() || Instant::now() >= deadline {
                return Err(pending("recording_stop_pending", "Stop all"));
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        Ok(entries
            .iter()
            .map(|entry| {
                entry
                    .status
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner)
                    .clone()
            })
            .collect())
    }
    pub fn status(
        &self,
        id: Option<&str>,
        control: &RequestControl,
    ) -> Result<RecordingStatus, EngineError> {
        if let Some(id) = id {
            return Ok(self.entry(id, control)?.status.lock().unwrap().clone());
        }
        // An aborted start may not have returned its ID. Select the newest recording belonging
        // to this session so recovery never requires replaying a possibly dispatched start.
        self.list(control)
            .into_iter()
            .max_by(|left, right| left.started_at.cmp(&right.started_at))
            .ok_or_else(|| failure("recording_not_found", "This session has no recording"))
    }
    pub fn stop(&self, id: &str, control: &RequestControl) -> Result<RecordingStatus, EngineError> {
        control.check_before_dispatch()?;
        let entry = self.entry(id, control)?;
        entry.stop.lock().unwrap().get_or_insert("requested");
        entry.control.cancel();
        let deadline = Instant::now() + Duration::from_secs(12);
        loop {
            let status = entry.status.lock().unwrap().clone();
            if entry.settled.load(std::sync::atomic::Ordering::Acquire) {
                return Ok(status);
            }
            if control.check_before_dispatch().is_err() || Instant::now() >= deadline {
                return Err(pending("recording_stop_pending", "Stop"));
            }
            std::thread::sleep(Duration::from_millis(10));
        }
    }
    pub fn end_turn(&self, session: &str) {
        self.stop_session(session, "turn_ended");
    }
    fn request_session_stop(&self, session: &str, reason: &'static str) -> Vec<Arc<Entry>> {
        let entries = self
            .entries
            .lock()
            .unwrap()
            .values()
            .filter(|entry| entry.owner == session)
            .cloned()
            .collect::<Vec<_>>();
        for entry in &entries {
            *entry.stop.lock().unwrap() = Some(reason);
            entry.control.cancel();
        }
        entries
    }
    fn stop_session(&self, session: &str, reason: &'static str) {
        let entries = self.request_session_stop(session, reason);
        // Drain before embedded stdio exit, so normal disconnect does not orphan partial media.
        let deadline = Instant::now() + Duration::from_secs(12);
        while entries
            .iter()
            .any(|entry| !entry.settled.load(std::sync::atomic::Ordering::Acquire))
            && Instant::now() < deadline
        {
            std::thread::sleep(Duration::from_millis(5));
        }
    }
}

#[cfg(not(target_os = "macos"))]
pub(crate) fn start(
    _: &LocalEngine,
    _: RecordingOptions,
    _: &RequestControl,
) -> Result<RecordingStatus, EngineError> {
    Err(EngineError::UnsupportedPlatform)
}

#[cfg(target_os = "macos")]
#[path = "recording_files.rs"]
mod files;
#[cfg(target_os = "macos")]
#[path = "recording_native.rs"]
mod native;
#[cfg(target_os = "macos")]
#[path = "recording_test_barrier.rs"]
mod test_barrier;
#[cfg(target_os = "macos")]
include!("recording_session.inc.rs");
