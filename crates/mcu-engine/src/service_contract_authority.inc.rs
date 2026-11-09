include!("service_input_authority.inc.rs");

impl LocalEngine {
    /// Resolve an action's owner-bound observation before any expectation, lease or target read.
    /// Capture IDs are admitted only for coordinate pointer operations.
    fn contract_observation(
        &self,
        request: &EngineRequest,
        control: &RequestControl,
    ) -> Result<Option<StoredObservation>, EngineError> {
        self.validate_element_only_request(request, control)?;
        // System/window IDs are owned by the separate system-authority store.
        if matches!(request, EngineRequest::SystemAction(_)) {
            return Ok(None);
        }
        let wire = serde_json::to_value(request)
            .map_err(|error| EngineError::InvalidInput(error.to_string()))?;
        let Some(id) = wire["observationId"].as_str() else {
            return Ok(None);
        };
        let stored = self.observation_store().get_for_pixel(id, control.session_id())?;
        if stored.authority_kind == ObservationAuthorityKind::Capture {
            let allowed = matches!(request,
                EngineRequest::CompatibilityAction(options)
                    if matches!(&options.target, InputTarget::Point { .. } | InputTarget::CapturePoint { .. })
                        && matches!(&options.operation,
                            CompatibilityOperation::Click { .. }
                            | CompatibilityOperation::Hover { .. }
                            | CompatibilityOperation::Scroll { .. }
                            | CompatibilityOperation::Drag { .. }
                            | CompatibilityOperation::ContextMenu { .. })
            );
            if !allowed {
                return Err(EngineError::ElementNotObserved);
            }
        }
        Ok(Some(stored))
    }

}
