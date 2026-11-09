// Draft, used by the disabled element-only fallback.
fn retain_authority_identities(elements: &mut Vec<ObservedElement>, identities: &[(String, u64)]) {
    let allowed = identities.iter().map(|(id, hash)| (id.as_str(), *hash))
        .collect::<HashMap<_, _>>();
    let mut retained = std::collections::HashSet::new();
    elements.retain(|row| {
        let keep = allowed.get(row.id.as_str()) == Some(&row.identity_hash)
            && row.parent_id.as_ref().is_none_or(|parent| retained.contains(parent));
        if keep { retained.insert(row.id.clone()); }
        keep
    });
}
impl StoredObservation {
    fn identities(&self) -> Vec<(String, u64)> {
        self.elements.iter().map(|row| (row.id.clone(), row.identity_hash)).collect()
    }
    fn require_coordinate_authority(&self) -> Result<(), EngineError> {
        if self.authority_mode == ObservationAuthorityMode::RetainedElementsOnly {
            return Err(EngineError::Structured {
                code: "element_only_authority".into(),
                message: "This observation permits only listed retained semantic elements. Coordinates and drag paths are disabled. Select a listed element or take a new stable observation and screenshot.".into(),
                details: serde_json::json!({"outcome":"refused","delivery":"not_delivered","replay":false,"authorityMode":"retained_elements_only","coordinateInput":false}),
            });
        }
        Ok(())
    }
    fn require_retained_element(&self, id: &str) -> Result<(), EngineError> {
        if self.elements.iter().any(|row| row.id == id) { Ok(()) }
        else { Err(EngineError::ElementNotObserved) }
    }
    fn inherit_observation_scope(&self, next: &mut Observation) -> Result<(), EngineError> {
        if self.authority_mode != ObservationAuthorityMode::RetainedElementsOnly { return Ok(()); }
        if next.app.pid != self.app.pid || next.app.bundle_id != self.app.bundle_id
            || !next.native_blockers.is_empty() || !next.distractions.is_empty()
            || next.truncated_by_time || next.app_unresponsive.is_some()
        { return Err(EngineError::StaleObservation); }
        retain_authority_identities(&mut next.elements, &self.identities());
        if next.elements.is_empty() { return Err(EngineError::StaleObservation); }
        next.windows.retain(|window| self.windows.iter().any(|prior| prior.window_id == window.window_id));
        next.authority_mode = self.authority_mode;
        next.truncated = true;
        Ok(())
    }
    fn restrict_to_identities(&mut self, identities: &[(String, u64)]) -> Result<(), EngineError> {
        if self.publicly_exposed || self.paired_public { return Err(EngineError::StaleObservation); }
        let mut elements = self.elements.clone();
        retain_authority_identities(&mut elements, identities);
        if elements.is_empty() { return Err(EngineError::StaleObservation); }
        self.elements = elements;
        self.authority_mode = ObservationAuthorityMode::RetainedElementsOnly;
        self.selector_tree_complete = false;
        self.coordinate_target = None;
        self.structural_scroll_target = None;
        Ok(())
    }
}
impl ObservationStore {
    fn trim_unpublished_prefix(
        &mut self,
        observation: &mut Observation,
        prefix_len: usize,
        owner: &str,
    ) -> Result<(), EngineError> {
        self.prune();
        let id = &observation.observation_id;
        let current = self.active.get(id).ok_or(EngineError::StaleObservation)?;
        if current.owner_session != owner { return Err(EngineError::StaleObservation); }
        if current.authority_kind != ObservationAuthorityKind::Observation
            || current.authority_family != *id || current.publicly_exposed || current.paired_public
            || current.elements != observation.elements || current.windows != observation.windows
            || self.active.values().any(|row| row.authority_family == *id && row.authority_kind == ObservationAuthorityKind::Capture)
            || !observation.truncated || observation.truncated_by_time || observation.app_unresponsive.is_some()
            || prefix_len == 0 || prefix_len >= observation.elements.len()
        {
            self.retire(id);
            return Err(EngineError::StaleObservation);
        }
        // The caller already proved full shared-row equality, suffix-only membership churn,
        // ancestor closure, input generation and complete independent capture privacy.
        let identities = observation.elements.iter().take(prefix_len)
            .map(|row| (row.id.clone(), row.identity_hash)).collect::<Vec<_>>();
        let current = self.active.get_mut(id).ok_or(EngineError::StaleObservation)?;
        if let Err(error) = current.restrict_to_identities(&identities) {
            self.retire(id);
            return Err(error);
        }
        observation.elements.truncate(prefix_len);
        observation.authority_mode = ObservationAuthorityMode::RetainedElementsOnly;
        observation.truncated = true;
        Ok(())
    }
}
