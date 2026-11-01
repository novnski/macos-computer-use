//! Cached operator policy and power readback. The app performs IOPM calls after engine replies.
use crate::{EngineError, LocalEngine};
use serde::{Deserialize, Serialize};
use std::sync::{
    Mutex,
    atomic::{AtomicBool, Ordering},
};
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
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
        }
        Ok(self.keep_awake_status())
    }
}
