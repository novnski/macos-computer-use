// The final pre-dispatch gate shared by every action that spends observation authority.
impl LocalEngine {
    fn consume_observation(
        &self,
        stored: &StoredObservation,
        observation_id: &str,
        control: &RequestControl,
    ) -> Result<(), EngineError> {
        control.check_before_dispatch()?;
        self.require_operator(control, &stored.app)?;
        if stored.owner_session != control.session_id() {
            return Err(EngineError::StaleObservation);
        }
        self.structured
            .require_explicit_observation(control.session_id(), stored.app.pid, stored.freshness_generation)?;
        self.interventions.validate(&stored.intervention)?;
        self.revalidate_capture_for_dispatch(stored, control)?;
        // Every read that can block happens before the final gate below.
        let on_screen = native::on_screen_window_ids();
        let key = native::target_key(&stored.app);
        // Final pre-dispatch gate. Lock order: observation store, then operator state (a leaf
        // lock). Stop, Pause and cancellation are read again in the same step that spends this
        // authority. A Stop applied before it always wins: nothing is sent and the authority
        // stays unspent. The caller dispatches next without blocking, so a Stop applied after it
        // finds the action already sent and reports it that way.
        let consumed = {
            let mut store = self.observation_store();
            control.check_live_before_dispatch()?;
            self.operator
                .require_allowed(control.session_id(), key.as_deref())?;
            store.consume(observation_id, control.session_id())
        };
        if !consumed {
            return Err(EngineError::StaleObservation);
        }
        self.distractions
            .note_action(control.session_id(), stored.app.pid, on_screen);
        Ok(())
    }
}
