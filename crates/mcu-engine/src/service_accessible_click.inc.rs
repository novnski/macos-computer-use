impl LocalEngine {
    fn compatibility_simple_click(
        &self,
        stored: &StoredObservation,
        observation_id: &str,
        element_id: &str,
        delivery: KeyDelivery,
        pointer_route: PointerRouteRequest,
        control: &RequestControl,
    ) -> Result<Option<ActionResult>, EngineError> {
        if !matches!(delivery, KeyDelivery::Background) {
            return Ok(None);
        }
        #[cfg(target_os = "macos")]
        native::verify_pointer_override(pointer_route)?;
        #[cfg(not(target_os = "macos"))]
        let _ = pointer_route;
        if stored.coordinate_target.is_some() {
            return Ok(None);
        }
        let row = stored
            .elements
            .iter()
            .find(|row| row.id == element_id)
            .ok_or(EngineError::ElementNotObserved)?;
        if row.actions.iter().any(|action| action == "AXPress") {
            return self
                .observed_action(observation_id, element_id, ObservedAction::Press, control)
                .map(Some);
        }
        #[cfg(target_os = "macos")]
        {
            if native::is_global_pointer_app(&stored.app)?
                && matches!(
                    row.role.as_deref(),
                    Some("AXTextField" | "AXTextArea" | "AXComboBox" | "AXSearchField" | "AXCell")
                )
            {
                let _focus = self.focus_guard.begin(control.session_id(), &stored.app);
                let result = native::focus_click(
                    stored,
                    element_id,
                    || self.consume_observation(stored, observation_id, control),
                    || self.pointer_checkpoint(control, &stored.app, &stored.intervention, None),
                )?;
                return self
                    .settled_action_successor(stored, result, control, None)
                    .map(Some);
            }
        }
        Ok(None)
    }
}
