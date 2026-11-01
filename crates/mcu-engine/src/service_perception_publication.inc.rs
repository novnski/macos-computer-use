impl LocalEngine {
    /// Called only after the server accepts a whole result exposing this owner-bound family.
    /// The stamped pre-read generation prevents an older read from acknowledging later input.
    fn acknowledge_public_observation(&self, id: &str, control: &RequestControl) -> Result<(), EngineError> {
        control.check_before_dispatch()?;
        let prepared = self.observation_store().get_for_pixel(id, control.session_id())?;
        // Policy may consult native process identity. Do not hold the store lock over that I/O.
        self.require_operator(control, &prepared.app)?;
        self.interventions.validate(&prepared.intervention)?;
        control.check_before_dispatch()?;
        let mut store = self.observation_store();
        let stored = store.get_for_pixel(id, control.session_id())?;
        if stored.authority_family != prepared.authority_family
            || stored.authority_kind != prepared.authority_kind
            || stored.created != prepared.created
            || stored.freshness_generation != prepared.freshness_generation
            || stored.app.pid != prepared.app.pid
            || stored.app.bundle_id != prepared.app.bundle_id
        {
            return Err(EngineError::StaleObservation);
        }
        let generation = stored.freshness_generation;
        if stored.authority_kind == ObservationAuthorityKind::Capture {
            let mut state = self.perception.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
            state.prune();
            if !state.visual.get(&stored.authority_family).is_some_and(|visual|
                visual.owner == control.session_id() && visual.capture.app.pid == stored.app.pid
                    && visual.generation == state.generation)
                || !state.retained.get(control.session_id()).is_some_and(|retained|
                    retained.id == id && !retained.acted)
            {
                return Err(EngineError::StaleObservation);
            }
        }
        self.structured.acknowledge_observed(control.session_id(), stored.app.pid, generation, id)?;
        store.mark_published(id, control.session_id());
        Ok(())
    }
    fn discard_perception_publication(
        &self,
        observation_id: &str,
        capture_id: Option<&str>,
        control: &RequestControl,
    ) {
        self.observation_store().retire(observation_id);
        let mut state = self.perception.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        state.visual.remove(observation_id);
        if capture_id.is_some_and(|id| state.retained.get(control.session_id()).is_some_and(|value| value.id == id)) {
            state.retained.remove(control.session_id());
        }
    }
    fn register_perception_capture_alias(
        &self,
        observation_id: &str,
        capture_id: &str,
        standalone: bool,
        size: (u32, u32),
        control: &RequestControl,
    ) -> Result<(), EngineError> {
        if standalone {
            self.observation_store().mark_capture_only(observation_id, control.session_id(), size)
        } else {
            self.observation_store().add_capture_alias(observation_id, capture_id.into(), control.session_id(), size)
        }
    }

    fn verify_perception_publication(
        &self,
        observation: &Observation,
        capture_id: &str,
        returned_image: bool,
        generation: u64,
        control: &RequestControl,
    ) -> Result<(), EngineError> {
        self.interventions.validate(&observation.intervention)?;
        self.require_operator(control, &observation.app)?;
        control.check_before_dispatch()?;
        // Recheck publication under store→perception ordering. A concurrent same-app read,
        // input, session cleanup or retained-image replacement cannot publish dead aliases.
        let mut store = self.observation_store();
        let canonical = store.get_for_pixel(&observation.observation_id, control.session_id())?;
        if returned_image {
            let alias = store.get_for_pixel(capture_id, control.session_id())?;
            if alias.authority_kind != ObservationAuthorityKind::Capture
                || alias.authority_family != canonical.authority_family
            {
                return Err(EngineError::StaleObservation);
            }
        }
        let state = self.perception.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        if state.generation != generation || !state.visual.contains_key(&observation.observation_id)
            || returned_image && !state.retained.get(control.session_id()).is_some_and(|value| value.id == capture_id)
        {
            return Err(EngineError::StaleObservation);
        }
        Ok(())
    }
}
