pub(super) fn perception_validate_retained(
    capture: &ScreenCapture,
    control: &RequestControl,
) -> Result<(), EngineError> {
    capture_checkpoint(control)?;
    if capture.source_identity.as_ref().is_none_or(|identity| crate::process_owner_identity(capture.app.pid).ok().as_ref() != Some(identity)) {
        return Err(super::perception::error("capture_target_unavailable", "Captured process identity changed"));
    }
    let app = resolve_target(&AppTarget::Pid {
        pid: capture.app.pid,
    })?;
    if app.bundle_id != capture.app.bundle_id || app.name != capture.app.name {
        return Err(super::perception::error(
            "capture_target_unavailable",
            "The captured app identity changed; retained pixels were discarded",
        ));
    }
    recording_publication_allowed(&app, control)?;
    capture_checkpoint(control)
}
pub(super) fn perception_validate_capture(
    capture: &ScreenCapture,
    control: &RequestControl,
) -> Result<(), EngineError> {
    perception_validate_retained(capture, control)?;
    let root = AXUIElement::application(capture.app.pid);
    root.set_messaging_timeout(0.2)
        .map_err(|error| EngineError::AccessibilityRead(error.to_string()))?;
    let window = capture_window(&root, capture.app.pid, Some(capture.window_id), control)
        .map_err(|error| capture_window_error(error, "retained_ax_revalidation", capture.app.pid, Some(capture.window_id)))?;
    if capture_window_frame(&window, control)? != capture.frame
        || capture_secure_regions(&window, control)? != capture.redacted_regions
    {
        return Err(super::perception::error(
            "observation_changed",
            "Window geometry or secure regions changed after capture",
        ));
    }
    capture_checkpoint(control)
}
