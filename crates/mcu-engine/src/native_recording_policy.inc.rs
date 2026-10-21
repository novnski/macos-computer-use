/// Finalized recording frames have already passed privacy scans. Refresh publication authority.
pub(super) fn recording_publication_allowed(
    app: &RunningApplication,
    control: &RequestControl,
) -> Result<(), EngineError> {
    capture_checkpoint(control)?;
    let current = resolve_target(&AppTarget::Pid { pid: app.pid })?;
    if current.pid != app.pid || current.bundle_id != app.bundle_id || current.name != app.name {
        return Err(EngineError::ApplicationNotFound);
    }
    let current_permissions = permissions();
    if !current_permissions.accessibility {
        return Err(EngineError::AccessibilityNotAllowed);
    }
    if !current_permissions.screen_recording {
        return Err(EngineError::ScreenRecordingNotAllowed);
    }
    capture_require_confirmation_answer()?;
    if let Some(reason) = capture_exclusion_reason(&current) {
        return Err(EngineError::CaptureExcluded(reason));
    }
    capture_checkpoint(control)
}
