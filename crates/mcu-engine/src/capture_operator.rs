//! Operator-only permission/privacy controls. These mutations have no agent wire request.
use crate::session_leases::SessionRegistry;
use crate::{EngineError, LocalEngine, Permissions};
use serde::{Deserialize, Serialize};
use std::sync::{Arc, Mutex};

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CapturePrivacySetting {
    pub key: String,
    pub never_capture: bool,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptureLifecycleStatus {
    pub active_requests: usize,
    pub stopping: bool,
    pub background_work: bool,
}
#[derive(Default)]
struct Admission {
    active: usize,
    restarting: bool,
    fresh_grant: Option<(std::time::Instant, bool)>,
    presentation_required: bool,
    presentation_ready: bool,
    sessions: SessionRegistry,
}
#[derive(Default)]
pub(crate) struct CaptureAdmission(Mutex<Admission>);
pub(crate) struct CaptureRequestGuard {
    admission: Arc<CaptureAdmission>,
    request_id: Option<uuid::Uuid>,
}
/// Operator-owned native modal/sheet lifetime, counted by the same request admission.
pub struct OperatorModalGuard {
    _request: CaptureRequestGuard,
}
pub(crate) struct AdmissionSnapshot {
    pub active_requests: usize,
    pub stopping: bool,
    pub presentation_required: bool,
    pub presentation_ready: bool,
    pub active_sessions: usize,
    pub recovering_sessions: usize,
    pub unknown_sessions: usize,
    pub resource_leases: usize,
}
impl Drop for CaptureRequestGuard {
    fn drop(&mut self) {
        let control = {
            let mut state = self
                .admission
                .0
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            state.active -= 1;
            self.request_id
                .and_then(|id| state.sessions.finish_request(id))
        };
        if let Some(control) = control {
            control.notify_cleanup_changed();
        }
    }
}
impl CaptureAdmission {
    pub(crate) fn note_fresh_grant(&self, granted: bool) {
        self.0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .fresh_grant = Some((std::time::Instant::now(), granted));
    }
    pub(crate) fn fresh_grant(&self) -> Option<bool> {
        self.0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .fresh_grant
            .filter(|(at, _)| at.elapsed() < std::time::Duration::from_secs(2))
            .map(|(_, granted)| granted)
    }

    pub fn enter(self: &Arc<Self>) -> Result<CaptureRequestGuard, EngineError> {
        self.enter_internal(false, None)
    }
    pub(crate) fn enter_session(self: &Arc<Self>) -> Result<CaptureRequestGuard, EngineError> {
        self.enter_internal(true, None)
    }
    pub(crate) fn enter_controlled(
        self: &Arc<Self>,
        control: &crate::RequestControl,
        session_only: bool,
    ) -> Result<CaptureRequestGuard, EngineError> {
        self.enter_internal(session_only, Some(control))
    }
    fn enter_internal(
        self: &Arc<Self>,
        session_only: bool,
        control: Option<&crate::RequestControl>,
    ) -> Result<CaptureRequestGuard, EngineError> {
        let mut state = self
            .0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if state.restarting {
            return Err(crate::perception::error(
                "screen_access_restart_pending",
                "The operator admitted an idle restart; no new work was started",
            ));
        }
        if !session_only && state.presentation_required && !state.presentation_ready {
            return Err(crate::perception::error(
                "engine_not_ready",
                "Operator presentation is not ready; no engine work was started",
            ));
        }
        let request_id = control
            .map(|control| state.sessions.admit_request(control, session_only))
            .transpose()?;
        state.active += 1;
        Ok(CaptureRequestGuard {
            admission: self.clone(),
            request_id,
        })
    }
    pub(crate) fn inspect<T>(&self, read: impl FnOnce(AdmissionSnapshot) -> T) -> T {
        let state = self
            .0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        read(AdmissionSnapshot {
            active_requests: state.active,
            stopping: state.restarting,
            presentation_required: state.presentation_required,
            presentation_ready: state.presentation_ready,
            active_sessions: state.sessions.len(),
            recovering_sessions: state.sessions.recovering(),
            unknown_sessions: state.sessions.unknown(),
            resource_leases: state.sessions.resources(),
        })
    }
    pub(crate) fn with_sessions<T>(&self, change: impl FnOnce(&mut SessionRegistry) -> T) -> T {
        let mut state = self
            .0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        change(&mut state.sessions)
    }
    pub(crate) fn prepare_restart(&self, idle: impl FnOnce() -> bool) -> Result<(), EngineError> {
        let mut state = self
            .0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if state.restarting
            || state.active != 0
            || !state.sessions.is_empty()
            || (state.presentation_required && !state.presentation_ready)
            || !idle()
        {
            return Err(crate::perception::error(
                "screen_access_restart_busy",
                "An engine request is still in flight; restart was not admitted",
            ));
        }
        state.restarting = true;
        Ok(())
    }
}
impl LocalEngine {
    pub(crate) fn operator_cancel_capture_work(&self, command: &crate::OperatorCommand) {
        #[cfg(target_os = "macos")]
        {
            let target = match command {
                crate::OperatorCommand::Pause | crate::OperatorCommand::StopAll => None,
                crate::OperatorCommand::StopTarget { key, .. } => Some(key.as_str()),
                _ => return,
            };
            crate::native::cancel_operator_capture_jobs(target);
            crate::perception_native::cancel_operator_jobs(target);
        }
        #[cfg(not(target_os = "macos"))]
        {
            let _ = command;
        }
    }

    pub fn operator_capture_confirmation_pending(&self) -> bool {
        #[cfg(target_os = "macos")]
        {
            crate::native::pending_capture_confirmation()
        }
        #[cfg(not(target_os = "macos"))]
        {
            false
        }
    }
    /// Acquire before showing a native dialog; retain until its native answer/close.
    pub fn operator_modal_guard(&self) -> Result<OperatorModalGuard, EngineError> {
        self.capture_admission
            .enter()
            .map(|request| OperatorModalGuard { _request: request })
    }
    /// Normal app startup calls this before exposing its socket. Explicit engine-only
    /// diagnostics keep the default mode and never claim that operator UI is installed.
    pub fn require_operator_presentation(&self) {
        let mut state = self
            .capture_admission
            .0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        state.presentation_required = true;
        state.presentation_ready = false;
    }
    pub fn mark_operator_presentation_ready(&self) {
        {
            let mut state = self
                .capture_admission
                .0
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if state.presentation_required && !state.restarting {
                state.presentation_ready = true;
            }
        }
        self.refresh_presentation();
    }
    /// Actual capture work for the one app-owned Power controller. Connected clients and
    /// lifecycle leases are deliberately excluded; they do not prevent idle sleep.
    pub fn operator_active_capture_work(&self) -> bool {
        let work = self.recordings.has_active();
        #[cfg(target_os = "macos")]
        {
            work || crate::native::pending_capture_jobs() > 0
                || crate::perception_native::has_jobs()
        }
        #[cfg(not(target_os = "macos"))]
        {
            work
        }
    }
    pub fn operator_capture_lifecycle(&self) -> CaptureLifecycleStatus {
        let state = self
            .capture_admission
            .0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let background_work = !state.sessions.is_empty()
            || (state.presentation_required && !state.presentation_ready)
            || !self.lifecycle_idle();
        CaptureLifecycleStatus {
            active_requests: state.active,
            stopping: state.restarting,
            background_work,
        }
    }
    pub fn operator_classify_apps(
        &self,
        apps: &[String],
    ) -> Result<Vec<serde_json::Value>, EngineError> {
        #[cfg(target_os = "macos")]
        {
            let control = crate::RequestControl::with_timeout(std::time::Duration::from_secs(2));
            let _policy = crate::native::policy_scope(&control, true, false, false)?;
            crate::native::operator_classify_apps(apps)
        }
        #[cfg(not(target_os = "macos"))]
        {
            let _ = apps;
            Err(EngineError::UnsupportedPlatform)
        }
    }
    pub fn operator_permissions(&self) -> Permissions {
        crate::native::permissions_with_confirmation()
    }
    pub fn operator_verify_screen_access(&self) -> Result<Permissions, EngineError> {
        let _request = self.capture_admission.enter()?;
        let status = self.operator.overview();
        if status.paused || status.stopped_all {
            return Err(EngineError::OperatorPaused);
        }
        #[cfg(target_os = "macos")]
        {
            let control = crate::RequestControl::with_timeout_for_session(
                std::time::Duration::from_secs(10),
                "operator-screen-verification",
            );
            let _ = crate::native::capture_probe(&control)?;
            Ok(crate::native::permissions_with_confirmation())
        }
        #[cfg(not(target_os = "macos"))]
        {
            Err(EngineError::UnsupportedPlatform)
        }
    }
    pub fn operator_request_screen_access(&self) -> Result<Permissions, EngineError> {
        let _request = self.capture_admission.enter()?;
        #[cfg(target_os = "macos")]
        {
            if !crate::simulated_missing_grants() {
                let _ = core_graphics::access::ScreenCaptureAccess.request();
            }
            Ok(self.operator_permissions())
        }
        #[cfg(not(target_os = "macos"))]
        {
            Err(EngineError::UnsupportedPlatform)
        }
    }
    pub fn operator_capture_privacy(&self) -> Result<Vec<CapturePrivacySetting>, EngineError> {
        #[cfg(target_os = "macos")]
        {
            crate::native::operator_capture_privacy()
        }
        #[cfg(not(target_os = "macos"))]
        {
            Err(EngineError::UnsupportedPlatform)
        }
    }
    pub fn operator_set_capture_excluded(
        &self,
        key: &str,
        excluded: bool,
    ) -> Result<(), EngineError> {
        let _request = self.capture_admission.enter()?;
        #[cfg(target_os = "macos")]
        {
            let _policy_write = self.capture_artifacts.begin_policy_change();
            crate::native::operator_set_capture_excluded(key, excluded)?;
            // Privacy changes discard every retained frame immediately, even for disconnected
            // sessions. Native capture rechecks the synchronized preference at publication.
            let mut state = self
                .perception
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            state.generation = state.generation.wrapping_add(1);
            state.retained.clear();
            state.retained_display.clear();
            state.visual.clear();
            Ok(())
        }
        #[cfg(not(target_os = "macos"))]
        {
            let _ = (key, excluded);
            Err(EngineError::UnsupportedPlatform)
        }
    }
    pub fn operator_prepare_capture_restart(&self) -> Result<(), EngineError> {
        self.capture_admission
            .prepare_restart(|| self.lifecycle_idle())
    }
    #[cfg(target_os = "macos")]
    pub(crate) fn operator_capture_target_allowed(
        &self,
        app: &crate::RunningApplication,
    ) -> Result<(), EngineError> {
        let status = self.operator.overview();
        if status.paused || status.stopped_all {
            return Err(EngineError::OperatorPaused);
        }
        let key = crate::native::target_key(app);
        if status
            .stopped_targets
            .iter()
            .any(|target| Some(target.key.as_str()) == key.as_deref())
        {
            return Err(EngineError::AppStoppedByUser);
        }
        Ok(())
    }
    /// Only an unlaunched/failed restart may clear intent. Call before accepting new work again.
    pub fn operator_cancel_capture_restart(&self) {
        let mut state = self
            .capture_admission
            .0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if !self.lifecycle.accepted() {
            state.restarting = false;
        }
    }
    pub fn operator_activity_thumbnail(
        &self,
        pid: i32,
        bounds: crate::ElementFrame,
    ) -> Result<Vec<u8>, EngineError> {
        self.operator_activity_preview(pid, bounds)
            .map(crate::ActivityPreview::into_bytes)
    }
    pub fn operator_activity_preview(
        &self,
        pid: i32,
        bounds: crate::ElementFrame,
    ) -> Result<crate::ActivityPreview, EngineError> {
        let _request = self.capture_admission.enter()?;
        #[cfg(target_os = "macos")]
        {
            crate::perception::valid_region(bounds)?;
            let control = crate::RequestControl::with_timeout_for_session(
                std::time::Duration::from_secs(8),
                "operator-activity-thumbnail",
            );
            let policy = self.operator_preview_policy()?;
            let app = crate::native::resolve_target(&crate::AppTarget::Pid { pid })?;
            let window = crate::native::perception_window_for_bounds(pid, bounds)?;
            self.operator_capture_target_allowed(&app)?;
            let capture = crate::native::capture(
                &crate::CaptureOptions {
                    target: crate::AppTarget::Pid { pid },
                    window_id: Some(window),
                },
                &control,
            )?;
            if capture.app.bundle_id != app.bundle_id {
                return Err(EngineError::ApplicationNotFound);
            }
            let image = crate::ImageOptions {
                max_long_edge: 320,
                max_pixels: 102_400,
                format: "jpeg".into(),
                quality: 65,
                ..Default::default()
            };
            let crop = crate::ElementFrame {
                x: 0.0,
                y: 0.0,
                width: f64::from(capture.pixel_width),
                height: f64::from(capture.pixel_height),
            };
            let encoded = crate::perception_native::encode(
                &capture.png,
                capture.pixel_width,
                capture.pixel_height,
                crop,
                &image,
                None,
                capture.frame,
                &control,
            )?;
            self.operator_capture_target_allowed(&capture.app)?;
            crate::native::perception_validate_capture(&capture, &control)?;
            let preview = crate::ActivityPreview::new(
                encoded.data,
                crate::CaptureSourceBinding::window(&capture)?,
                policy,
            );
            self.operator_validate_activity_preview(&preview)?;
            Ok(preview)
        }
        #[cfg(not(target_os = "macos"))]
        {
            let _ = (pid, bounds);
            Err(EngineError::UnsupportedPlatform)
        }
    }
}
