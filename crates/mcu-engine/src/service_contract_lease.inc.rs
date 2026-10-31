impl LocalEngine {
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
            if focus::frontmost_pid() == Some(stored.app.pid)
                || (status.input_idle_seconds >= required && status.allowed_now)
            {
                // Native target preparation happens after this wait. The primitive still
                // rechecks idleness, policy and its fresh target before consuming authority.
                self.interventions.validate(&stored.intervention)?;
                return Ok(started.elapsed().as_millis().min(u128::from(u64::MAX)) as u64);
            }
            if Instant::now() >= deadline {
                self.foreground_policy.authorize("foreground lease")?;
                return Err(EngineError::Remote {
                    code: "user_not_idle".into(),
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
