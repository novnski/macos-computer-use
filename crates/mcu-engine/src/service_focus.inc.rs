impl LocalEngine {
    fn note_completed_native_read(
        &self,
        result: &Result<EngineResponse, EngineError>,
        control: &RequestControl,
    ) {
        let app = match result {
            Ok(EngineResponse::Observe(value)) => Some(&value.app),
            Ok(EngineResponse::Capture(value)) => Some(&value.app),
            Ok(EngineResponse::SystemRead(value)) => value.app.as_ref(),
            Ok(EngineResponse::MenuList(value)) => Some(&value.app),
            Ok(EngineResponse::Blockers(value)) => value.target.as_ref(),
            Ok(EngineResponse::CompatibilityWait(value)) => value
                .observation
                .as_ref()
                .map(|observation| &observation.app),
            _ => None,
        };
        if let Some(app) = app.filter(|app| app.pid > 0) {
            self.focus_guard.note_read_target(control.session_id(), app);
        }
    }
}
