const MAX_ABANDON_IDS: usize = 1024;

impl LocalEngine {
    /// Called only after the server witnesses these IDs in a final result. One transaction
    /// publishes the AX look and its capture alias, or neither. The stamped pre-read generation
    /// prevents an older read from acknowledging later input.
    fn acknowledge_public_observation(
        &self,
        observation_id: &str,
        capture_id: Option<&str>,
        control: &RequestControl,
    ) -> Result<(), EngineError> {
        // The AX look goes last so the registry names the look, never its pixel alias.
        let ids: Vec<&str> = capture_id.into_iter().chain([observation_id]).collect();
        if capture_id == Some(observation_id) {
            return Err(EngineError::StaleObservation);
        }
        control.check_before_dispatch()?;
        let read_rows = |store: &mut ObservationStore| {
            ids.iter().map(|id| store.get_for_pixel(id, control.session_id())).collect::<Result<Vec<_>, _>>()
        };
        let prepared = read_rows(&mut self.observation_store())?;
        let first = &prepared[0];
        if capture_id.is_some()
            && (first.authority_kind != ObservationAuthorityKind::Capture
                || prepared[1].authority_kind != ObservationAuthorityKind::Observation
                || first.authority_family != prepared[1].authority_family
                || first.freshness_generation != prepared[1].freshness_generation
                || first.app.pid != prepared[1].app.pid)
        {
            return Err(EngineError::StaleObservation);
        }
        // Policy may consult native process identity. Do not hold the store lock over that I/O.
        self.require_operator(control, &first.app)?;
        // A look that claims to be clean must still match the input monitor, so an older read
        // cannot acknowledge later input. A look already stamped requiresRequery acknowledges
        // nothing: every action re-validates its stamp and refuses with the intervention code
        // (user_interaction_active, then user_intervention_requires_observation). Publishing it
        // keeps that guidance; revoking it would turn the caller's next step into stale_observation.
        for row in prepared.iter().filter(|row| !row.intervention.requires_requery) {
            self.interventions.validate(&row.intervention)?;
        }
        control.check_before_dispatch()?;
        let mut store = self.observation_store();
        let current = read_rows(&mut store)?;
        for (stored, prepared) in current.iter().zip(&prepared) {
            if stored.authority_family != prepared.authority_family
                || stored.authority_kind != prepared.authority_kind
                || stored.created != prepared.created
                || stored.freshness_generation != prepared.freshness_generation
                || stored.app.pid != prepared.app.pid
                || stored.app.bundle_id != prepared.app.bundle_id
            {
                return Err(EngineError::StaleObservation);
            }
        }
        for (id, stored) in ids.iter().zip(&current) {
            if stored.authority_kind == ObservationAuthorityKind::Capture {
                let mut state = self.perception.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
                state.prune();
                if !state.visual.get(&stored.authority_family).is_some_and(|visual|
                    visual.owner == control.session_id() && visual.capture.app.pid == stored.app.pid
                        && visual.generation == state.generation)
                    || !state.retained.get(control.session_id()).is_some_and(|retained|
                        retained.id == *id && !retained.acted)
                {
                    return Err(EngineError::StaleObservation);
                }
            }
        }
        let look = ids.last().copied().unwrap_or(observation_id);
        self.structured.acknowledge_observed(control.session_id(), first.app.pid, first.freshness_generation, look)?;
        for id in &ids {
            store.mark_published(id, control.session_id());
        }
        Ok(())
    }

    /// Retire exactly the named families. Foreign, missing or consumed IDs change nothing and
    /// look identical, so this discloses nothing. A commit whose reply was lost may have named
    /// one of these IDs as the session's look; only that exact look is rolled back.
    fn abandon_public_observations(&self, ids: &[String], control: &RequestControl) -> Result<(), EngineError> {
        // Never ignore part of a list: the caller clears its fence for every ID it sent.
        if ids.len() > MAX_ABANDON_IDS {
            return Err(EngineError::InvalidInput("too many observations to abandon".into()));
        }
        let owner = control.session_id();
        let mut store = self.observation_store();
        let mut state = self.perception.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        for id in ids {
            let Some(abandoned) = store.abandon_family(id, owner) else { continue; };
            self.structured.forget_abandoned_look(owner, abandoned.pid, &abandoned.ids);
            for family in abandoned.ids.iter().chain(abandoned.family.iter()) {
                if state.visual.get(family).is_some_and(|visual| visual.owner == owner) {
                    state.visual.remove(family);
                }
            }
            if state.retained.get(owner).is_some_and(|retained| abandoned.ids.contains(&retained.id)) {
                state.retained.remove(owner);
            }
        }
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
