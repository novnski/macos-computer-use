impl LocalEngine {
    fn preflight_contract_lease(
        &self,
        request: &EngineRequest,
        control: &RequestControl,
    ) -> Result<Option<u64>, EngineError> {
        let EngineRequest::ActionContract(options) = request else {
            return Ok(None);
        };
        options.options.validate()?;
        let wire = serde_json::to_value(&options.request)
            .map_err(|error| EngineError::InvalidInput(error.to_string()))?;
        if wire["delivery"] != "foreground_lease"
            && wire["operation"]["delivery"] != "foreground_lease"
        {
            return Ok(None);
        }
        let stored = self.contract_observation(options.request.as_ref(), control)?
            .ok_or_else(|| EngineError::InvalidInput("foreground delivery requires an observation".into()))?;
        if let Some(expect) = options.options.expect.clone() {
            contract_expectation::Expectation::parse(expect, &stored)?;
        }
        self.await_contract_lease(&stored, &options.options, control)
            .map(Some)
    }

    fn await_contract_lease(
        &self,
        stored: &StoredObservation,
        options: &CommonActionOptions,
        control: &RequestControl,
    ) -> Result<u64, EngineError> {
        let started = Instant::now();
        let deadline = started + Duration::from_millis(options.lease_timeout_ms.unwrap_or(15_000));
        let required = options.lease_idle_ms.unwrap_or(2_000) as f64 / 1_000.0;
        loop {
            control.check_before_dispatch()?;
            self.require_operator(control, &stored.app)?;
            let status = self.foreground_policy.status();
            if matches!(status.mode, ForegroundMode::Never) {
                self.foreground_policy.authorize("foreground lease")?;
            }
            if app_activation::frontmost_pid() == Some(stored.app.pid)
                || (status.input_idle_seconds >= required && status.allowed_now)
            {
                // Native target preparation happens after this wait. The primitive still
                // rechecks idleness, policy and its fresh target before consuming authority.
                self.interventions.validate(&stored.intervention)?;
                return Ok(started.elapsed().as_millis().min(u128::from(u64::MAX)) as u64);
            }
            if Instant::now() >= deadline {
                self.foreground_policy.authorize("foreground lease")?;
                // A busy user has one code in the Rust worker (lease-video.md).
                return Err(EngineError::Remote {
                    code: "user_interaction_active".into(),
                    message: "The lease idle timeout elapsed; nothing was activated or sent."
                        .into(),
                    outcome: mcu_protocol::Outcome::Refused,
                });
            }
            std::thread::sleep(
                deadline
                    .saturating_duration_since(Instant::now())
                    .min(Duration::from_millis(25)),
            );
        }
    }
}
