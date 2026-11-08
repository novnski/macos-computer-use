use super::{EngineError, InterventionStatus};

pub(super) struct InterventionRead {
    pid: i32,
}

pub(super) struct InterventionMonitor;

impl InterventionMonitor {
    pub(super) fn new() -> Self {
        Self
    }

    pub(super) fn begin(&self, pid: i32) -> InterventionRead {
        InterventionRead { pid }
    }

    pub(super) fn finish(
        &self,
        read: InterventionRead,
        _acknowledge: bool,
    ) -> InterventionStatus {
        InterventionStatus::unavailable(read.pid)
    }

    pub(super) fn validate(&self, _expected: &InterventionStatus) -> Result<(), EngineError> {
        Err(EngineError::UnsupportedPlatform)
    }

    pub(super) fn expect_pointer(&self, _pid: i32, _x: f64, _y: f64) {}

    pub(super) fn acknowledge_session(&self, _session: &str, _status: &InterventionStatus) {}

    pub(super) fn require_session_acknowledged(
        &self,
        _session: &str,
        _pid: i32,
    ) -> Result<(), EngineError> {
        Ok(())
    }

    pub(super) fn session_monitors(&self, _session: &str) -> Vec<serde_json::Value> {
        Vec::new()
    }

    pub(super) fn release_session(&self, _session: &str) {}
}
