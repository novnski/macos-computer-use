//! Operator-only JPEG bytes retain their source and policy through the final write.
use crate::{CaptureSourceBinding, EngineError, LocalEngine, RequestControl};
use std::time::Duration;

pub struct ActivityPreview {
    bytes: Vec<u8>,
    source: CaptureSourceBinding,
    policy: String,
}

impl ActivityPreview {
    pub(crate) fn new(bytes: Vec<u8>, source: CaptureSourceBinding, policy: String) -> Self {
        Self {
            bytes,
            source,
            policy,
        }
    }
    pub fn bytes(&self) -> &[u8] {
        &self.bytes
    }
    pub(crate) fn into_bytes(self) -> Vec<u8> {
        self.bytes
    }
}

impl LocalEngine {
    pub(crate) fn operator_preview_policy(&self) -> Result<String, EngineError> {
        self.capture_artifacts.snapshot(
            &self.worker_health().instance_id,
            "operator-activity-thumbnail",
        )
    }
    pub fn operator_validate_activity_preview(
        &self,
        preview: &ActivityPreview,
    ) -> Result<(), EngineError> {
        let app = preview.source.current_app()?;
        #[cfg(target_os = "macos")]
        self.operator_capture_target_allowed(&app)?;
        if self.operator_preview_policy()? != preview.policy {
            return Err(crate::perception::error(
                "capture_policy_changed",
                "preview policy changed before publication",
            ));
        }
        #[cfg(target_os = "macos")]
        crate::native::recording_publication_allowed(
            &app,
            &RequestControl::with_timeout_for_session(
                Duration::from_secs(2),
                "operator-activity-thumbnail",
            ),
        )?;
        Ok(())
    }
}
