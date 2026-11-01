// Capture guard keeps the implicit-window proof and does not publish a fresh look.
impl LocalEngine {
    fn guarded_capture(
        &self,
        options: CaptureOptions,
        control: &RequestControl,
    ) -> Result<ScreenCapture, EngineError> {
        self.guarded_capture_with_implicit_guard(options, control, None)
    }

    fn guarded_capture_with_implicit_guard(
        &self,
        options: CaptureOptions,
        control: &RequestControl,
        implicit_started: Option<u64>,
    ) -> Result<ScreenCapture, EngineError> {
        self.operator.require_allowed(control.session_id(), None)?;
        let app = native::resolve_target(&options.target)?;
        self.require_operator(control, &app)?;
        self.focus_guard.note_read_target(control.session_id(), &app);
        let capture_options = CaptureOptions {
            target: AppTarget::Pid { pid: app.pid },
            window_id: options.window_id,
        };
        #[cfg(target_os = "macos")]
        let capture = if let Some(started) = implicit_started {
            native::capture_implicit_observe(&capture_options, control, started)?
        } else {
            native::capture(&capture_options, control)?
        };
        #[cfg(not(target_os = "macos"))]
        let capture = {
            let _ = implicit_started;
            native::capture(&capture_options, control)?
        };
        self.require_operator(control, &app)?;
        control.check_before_dispatch()?;
        Ok(capture)
    }

}
