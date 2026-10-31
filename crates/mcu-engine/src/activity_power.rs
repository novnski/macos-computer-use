//! Cached operator policy and power readback. The app performs IOPM calls after engine replies.
use crate::{EngineError, LocalEngine};
use serde::{
    Deserialize, Serialize,
    ser::{SerializeStruct, Serializer},
};
use std::sync::{
    Condvar, Mutex,
    atomic::{AtomicBool, Ordering},
};
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KeepAwakeStatus {
    pub active: bool,
    pub display: bool,
    pub display_allowed: bool,
    pub idle_released: bool,
    pub idle_limit_seconds: u64,
    pub active_tasks: usize,
    pub error: Option<String>,
}
#[derive(Default)]
pub(crate) struct PowerState {
    pub allowed: AtomicBool,
    pub status: Mutex<KeepAwakeStatus>,
    changed: Condvar,
}
impl Serialize for KeepAwakeStatus {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let mut s = serializer.serialize_struct("KeepAwakeStatus", 10)?;
        s.serialize_field("active", &self.active)?;
        s.serialize_field("display", &self.display)?;
        s.serialize_field("displayAllowed", &self.display_allowed)?;
        s.serialize_field("idleReleased", &self.idle_released)?;
        s.serialize_field("idleLimitSeconds", &self.idle_limit_seconds)?;
        s.serialize_field("activeTasks", &self.active_tasks)?;
        s.serialize_field("error", &self.error)?;
        s.serialize_field("systemSleepPrevented", &self.active)?;
        s.serialize_field("displaySleepPrevented", &self.display)?;
        s.serialize_field(
            "assertionName",
            "macOS Computer Use: computer-use task active",
        )?;
        s.end()
    }
}
impl LocalEngine {
    /// Local app-only policy update; never exposed through EngineRequest.
    pub fn operator_set_display_awake_allowed(&self, allowed: bool) {
        self.presentation
            .power
            .allowed
            .store(allowed, Ordering::Release);
    }
    pub fn operator_update_keep_awake(&self, mut status: KeepAwakeStatus) {
        status.display_allowed = self.presentation.power.allowed.load(Ordering::Acquire);
        *self
            .presentation
            .power
            .status
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = status;
        self.presentation.power.changed.notify_all();
    }
    pub fn keep_awake_status(&self) -> KeepAwakeStatus {
        let mut status = self
            .presentation
            .power
            .status
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone();
        status.display_allowed = self.presentation.power.allowed.load(Ordering::Acquire);
        status
    }
    pub(crate) fn keep_awake_request(
        &self,
        session: &str,
        display: Option<bool>,
    ) -> Result<KeepAwakeStatus, EngineError> {
        if let Some(on) = display {
            self.operator.require_allowed(session, None)?;
            if on && !self.presentation.power.allowed.load(Ordering::Acquire) {
                return Err(EngineError::DisplayAwakeNotAllowed);
            }
            self.presentation.display_request(session, on);
            let end = std::time::Instant::now() + std::time::Duration::from_millis(500);
            let mut status = self
                .presentation
                .power
                .status
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            while status.display != on && status.error.is_none() && std::time::Instant::now() < end
            {
                let wait = end.saturating_duration_since(std::time::Instant::now());
                (status, _) = self
                    .presentation
                    .power
                    .changed
                    .wait_timeout(status, wait)
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
            }
        }
        Ok(self.keep_awake_status())
    }
}
