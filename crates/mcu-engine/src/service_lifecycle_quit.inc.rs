impl LocalEngine {
    fn quit_app(
        &self,
        options: QuitAppOptions,
        control: &RequestControl,
    ) -> Result<serde_json::Value, EngineError> {
        if options.protected_pids.len() > 256
            || options.protected_pids.iter().any(|pid| *pid <= 0)
            || !(500..=30_000).contains(&options.timeout_ms)
            || options
                .summary
                .as_ref()
                .is_some_and(|summary| summary.chars().count() > 200)
        {
            return Err(EngineError::InvalidInput(
                "quit timeoutMs must be 500..30000 and summary at most 200 characters".into(),
            ));
        }
        if !native::permissions().accessibility {
            return Err(EngineError::AccessibilityNotAllowed);
        }
        self.operator.require_allowed(control.session_id(), None)?;
        let app = native::system_resolve_target(&AppTarget::Query {
            query: options.app.clone(),
        })?;
        if options.protected_pids.contains(&app.pid) {
            return Err(EngineError::Remote {
                code: "cannot_quit_self".into(),
                message: "The target runs the calling agent; nothing was sent.".into(),
                outcome: Outcome::Refused,
            });
        }
        self.require_operator(control, &app)?;
        let intervention = self
            .interventions
            .finish(self.interventions.begin(app.pid), true);
        let _focus = self.focus_guard.begin(control.session_id(), &app);
        let mut result = native::quit_application(&options, &app, control, || {
            self.require_operator(control, &app)?;
            self.interventions.validate(&intervention)
        })?;
        let ids = self
            .observation_store()
            .active
            .iter()
            .filter(|(_, stored)| stored.app.pid == app.pid)
            .map(|(id, _)| id.clone())
            .collect::<Vec<_>>();
        for id in ids {
            self.observation_store().retire(&id);
        }
        if let Some(summary) = options.summary {
            result["summary"] = serde_json::json!(summary);
        }
        Ok(result)
    }
}
