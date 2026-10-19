impl LocalEngine {
    fn observed_press_key(
        &self,
        observation_id: &str,
        key: &str,
        duration_ms: u64,
        delivery: KeyDelivery,
        control: &RequestControl,
    ) -> Result<ActionResult, EngineError> {
        let stored = {
            let mut observations = self.observation_store();
            observations.get(observation_id)
        }?;
        self.require_operator(control, &stored.app)?;
        let _focus = self
            .focus_guard
            .begin(control.session_id(), &stored.app);
        let lease = match delivery {
            KeyDelivery::Background => None,
            KeyDelivery::ForegroundLease => Some(foreground::ForegroundLease::begin(
                self.foreground_policy.clone(),
                self.focus_guard.clone(),
                &stored.app,
                Duration::from_millis(duration_ms),
            )?),
        };
        let result = native::press_key(
            &stored,
            key,
            duration_ms,
            delivery,
            || self.consume_observation(&stored, observation_id, control),
            || {
                control.check_after_dispatch()?;
                if let Some(lease) = lease.as_ref() {
                    self.require_operator(control, &stored.app)
                        .map_err(|error| {
                            EngineError::ForegroundLeaseInterrupted(error.code().to_string())
                        })?;
                    lease.checkpoint().map_err(|error| {
                        EngineError::ForegroundLeaseInterrupted(error.code().to_string())
                    })?;
                }
                self.interventions.validate(&stored.intervention)
            },
        )?;
        let mut result = self.action_successor(&stored, result);
        if let Some(lease) = lease {
            result.foreground_lease = Some(lease.finish());
        }
        Ok(result)
    }
}
