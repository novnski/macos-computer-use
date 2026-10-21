impl LocalEngine {
    fn guarded_display_capture(
        &self,
        options: DisplayCaptureOptions,
        control: &RequestControl,
    ) -> Result<DisplayCapture, EngineError> {
        self.operator.require_allowed(control.session_id(), None)?;
        let capture = native::capture_display(&options, control, |app| self.require_operator(control, app))?;
        self.operator.require_allowed(control.session_id(), None)?;
        control.check_after_dispatch()?;
        Ok(capture)
    }
}
