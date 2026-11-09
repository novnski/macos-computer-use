impl LocalEngine {
    fn validate_element_only_request(
        &self,
        request: &EngineRequest,
        control: &RequestControl,
    ) -> Result<(), EngineError> {
        if let EngineRequest::ActionContract(options) = request {
            return self.validate_element_only_request(&options.request, control);
        }
        // This guard restricts AX observation families only. Separate system/desktop
        // authorities keep their own validation and foreground-policy precedence.
        if matches!(request, EngineRequest::SystemAction(_) | EngineRequest::DesktopAction(_) | EngineRequest::AgentDesk(_))
            || !is_native_mutation(request)
        { return Ok(()); }
        let wire = serde_json::to_value(request)
            .map_err(|error| EngineError::InvalidInput(error.to_string()))?;
        let Some(id) = wire["observationId"].as_str() else { return Ok(()); };
        // Missing/foreign/expired AX IDs are not evidence of restricted authority.
        // Leave the existing dispatcher to return its exact admission error in order.
        let stored = match self.observation_store().get_for_pixel(id, control.session_id()) {
            Ok(stored) => stored,
            Err(EngineError::StaleObservation) => return Ok(()),
            Err(error) => return Err(error),
        };
        if stored.authority_mode != ObservationAuthorityMode::RetainedElementsOnly {
            return Ok(());
        }
        match request {
            EngineRequest::CompatibilityAction(options) => {
                // Even an Element start cannot authorize a free-form coordinate path.
                if matches!(&options.operation, CompatibilityOperation::Drag { .. }) {
                    return stored.require_coordinate_authority();
                }
                match &options.target {
                    InputTarget::Element { element_id } => stored.require_retained_element(element_id),
                    _ => stored.require_coordinate_authority(),
                }
            }
            EngineRequest::Drag(_) => stored.require_coordinate_authority(),
            // Native semantic operations carry an exact elementId. Non-element operations
            // such as PressKey/ObservationMenu may not borrow this restricted observation.
            _ => match wire["elementId"].as_str() {
                Some(element) => stored.require_retained_element(element),
                None => stored.require_coordinate_authority(),
            },
        }
    }
}
