impl LocalEngine {
    pub fn type_text(
        &self,
        options: TypeTextOptions,
        trace: TraceContext,
    ) -> Result<ActionResult, EngineError> {
        match self.handle(EngineRequest::TypeText(options), trace)? {
            EngineResponse::TypeText(result) => Ok(result),
            _ => unreachable!("type-text request returned the wrong response"),
        }
    }

    fn observed_type_text(
        &self,
        options: &TypeTextOptions,
        control: &RequestControl,
    ) -> Result<ActionResult, EngineError> {
        // One whole-action ceiling covers preflight, dispatch, readback and successor.
        // A shorter caller deadline still wins; cloned controls share cancellation state.
        let whole_deadline = Instant::now() + Duration::from_secs(20);
        let mut bounded = control.clone();
        bounded.deadline = Some(control.deadline.map_or(whole_deadline, |deadline| {
            deadline.min(whole_deadline)
        }));
        bounded.check_before_dispatch()?;
        let stored = {
            let mut observations = self.observation_store();
            observations.get(&options.observation_id)
        }?;
        self.require_operator(&bounded, &stored.app)?;
        let _focus = self.focus_guard.begin(bounded.session_id(), &stored.app);
        let prepared = native::prepare_type_text(&stored, options)?;
        bounded.check_before_dispatch()?;
        let lease = match options.delivery {
            KeyDelivery::Background => None,
            KeyDelivery::ForegroundLease => Some(foreground::ForegroundLease::begin(
                self.foreground_policy.clone(),
                self.focus_guard.clone(),
                &stored.app,
                bounded.remaining().unwrap_or(Duration::ZERO),
                "foreground typed text",
            )?),
        };
        let result = native::execute_type_text(
            &stored,
            options,
            prepared,
            || {
                bounded.check_before_dispatch()?;
                self.require_operator(&bounded, &stored.app)?;
                self.interventions.validate(&stored.intervention)?;
                if let Some(lease) = lease.as_ref() {
                    lease.checkpoint().map_err(|_| EngineError::ForegroundActivationFailed)?;
                }
                Ok(())
            },
            || self.consume_observation(&stored, &options.observation_id, &bounded),
            || self.successor_checkpoint(&bounded, &stored.app, &stored.intervention, lease.as_ref()),
        )?;
        let mut result = if result.typing.as_ref().is_some_and(|typing| typing.verified) {
            self.settled_action_successor(&stored, result, &bounded, lease.as_ref())?
        } else {
            self.successor_checkpoint(&bounded, &stored.app, &stored.intervention, lease.as_ref())?;
            result
        };
        if let Some(lease) = lease {
            result.foreground_lease = Some(lease.finish());
        }
        Ok(result)
    }
}
