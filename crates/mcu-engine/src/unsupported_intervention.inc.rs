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
}
