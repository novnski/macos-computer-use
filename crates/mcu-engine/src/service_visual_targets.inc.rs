impl LocalEngine {
    pub(crate) fn resolve_visual_element_id(
        &self,
        observation_id: &str,
        visual_id: &str,
        control: &RequestControl,
    ) -> Result<Option<String>, EngineError> {
        let stored = self.observation_store().get(observation_id)?;
        self.require_operator(control, &stored.app)?;
        self.interventions.validate(&stored.intervention)?;
        let state = self
            .perception
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let authority = state
            .visual
            .get(observation_id)
            .filter(|value| value.owner == control.session_id())
            .ok_or_else(|| {
                perception::error(
                    "visual_target_not_observed",
                    "Visual targets belong to another or expired observation",
                )
            })?;
        let intent = authority.intents.get(visual_id).ok_or_else(|| {
            perception::error(
                "visual_target_not_observed",
                "This visual ID was not returned",
            )
        })?;
        let Some(id) = intent["elementId"]
            .as_str()
            .filter(|_| intent["kind"] == "element")
        else {
            return Ok(None);
        };
        let element = stored
            .elements
            .iter()
            .find(|element| element.id == id)
            .ok_or(EngineError::ElementNotObserved)?;
        if element.secure {
            return Err(EngineError::SecureField);
        }
        if element.enabled == Some(false) {
            return Err(EngineError::ElementDisabled);
        }
        Ok(Some(id.into()))
    }

    pub(crate) fn describe_visual_intent(
        &self,
        observation_id: &str,
        visual_id: &str,
        control: &RequestControl,
    ) -> Result<serde_json::Value, EngineError> {
        let stored = self.observation_store().get(observation_id)?;
        self.require_operator(control, &stored.app)?;
        self.interventions.validate(&stored.intervention)?;
        let authority = self
            .perception
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .visual
            .get(observation_id)
            .filter(|value| value.owner == control.session_id())
            .cloned()
            .ok_or_else(|| {
                perception::error(
                    "visual_target_not_observed",
                    "Visual targets belong to another or expired observation",
                )
            })?;
        let mut intent = authority.intents.get(visual_id).cloned().ok_or_else(|| {
            perception::error(
                "visual_target_not_observed",
                "This visual ID was not returned",
            )
        })?;
        if intent["kind"] == "shape" {
            return Err(perception::error(
                "visual_intent_unavailable",
                "An unlabeled shape has no semantic identity for a later observation; observe again",
            ));
        }
        #[cfg(target_os = "macos")]
        native::perception_validate_capture(&authority.capture, control)?;
        intent["windowId"] = serde_json::json!(authority.window.window_id);
        intent["windowTitle"] = serde_json::json!(authority.window.title);
        intent["appPid"] = serde_json::json!(authority.capture.app.pid);
        intent["bundleId"] = serde_json::json!(authority.capture.app.bundle_id);
        Ok(intent)
    }
    pub(crate) fn alias_visual_authority(
        &self,
        from: &str,
        to: &str,
        control: &RequestControl,
    ) -> Result<(), EngineError> {
        let stored = self.observation_store().get(to)?;
        self.require_operator(control, &stored.app)?;
        self.interventions.validate(&stored.intervention)?;
        let authority = self
            .perception
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .visual
            .get(from)
            .filter(|value| {
                value.owner == control.session_id()
                    && value.created.elapsed() < Duration::from_secs(60)
            })
            .cloned();
        if let Some(authority) = authority {
            if authority.capture.app.pid != stored.app.pid
                || authority.capture.app.bundle_id != stored.app.bundle_id
            {
                return Err(EngineError::StaleObservation);
            }
            #[cfg(target_os = "macos")]
            native::perception_validate_capture(&authority.capture, control)?;
            self.perception
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .visual
                .insert(to.into(), authority);
        }
        Ok(())
    }
    pub(crate) fn resolve_capture_point(
        &self,
        observation_id: &str,
        x: f64,
        y: f64,
        control: &RequestControl,
    ) -> Result<Option<([f64; 2], ObservedWindow)>, EngineError> {
        let authority = {
            self.perception
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .visual
                .get(observation_id)
                .filter(|value| value.owner == control.session_id())
                .cloned()
        };
        let Some(authority) = authority else {
            return Ok(None);
        };
        let Some((width, height)) = authority.capture_space else {
            return Ok(None);
        };
        if !x.is_finite()
            || !y.is_finite()
            || x < 0.0
            || y < 0.0
            || x >= f64::from(width)
            || y >= f64::from(height)
        {
            return Err(perception::error(
                "outside_app_window",
                "Point is outside the returned screenshot's pixel space",
            ));
        }
        let stored = self.observation_store().get(observation_id)?;
        self.require_operator(control, &stored.app)?;
        self.interventions.validate(&stored.intervention)?;
        #[cfg(target_os = "macos")]
        native::perception_validate_capture(&authority.capture, control)?;
        let frame = authority.capture.frame;
        let point = [
            frame.x + x * frame.width / f64::from(width),
            frame.y + y * frame.height / f64::from(height),
        ];
        if authority.capture.redacted_regions.iter().any(|mask| {
            point[0] >= mask.x
                && point[0] < mask.x + mask.width
                && point[1] >= mask.y
                && point[1] < mask.y + mask.height
        }) {
            return Err(EngineError::SecureField);
        }
        control.check_before_dispatch()?;
        Ok(Some((point, authority.window)))
    }
    pub(crate) fn resolve_visual_target(
        &self,
        observation_id: &str,
        visual_id: &str,
        control: &RequestControl,
    ) -> Result<([f64; 2], ObservedWindow), EngineError> {
        let stored = self.observation_store().get(observation_id)?;
        self.require_operator(control, &stored.app)?;
        self.interventions.validate(&stored.intervention)?;
        let authority = {
            self.perception
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .visual
                .get(observation_id)
                .filter(|value| value.owner == control.session_id())
                .cloned()
        }
        .ok_or_else(|| {
            perception::error(
                "visual_target_not_observed",
                "No visual targets belong to this session and observation",
            )
        })?;
        if let Some(id) = authority
            .intents
            .get(visual_id)
            .and_then(|intent| intent["elementId"].as_str())
        {
            let element = stored
                .elements
                .iter()
                .find(|element| element.id == id)
                .ok_or(EngineError::ElementNotObserved)?;
            if element.secure {
                return Err(EngineError::SecureField);
            }
            if element.enabled == Some(false) {
                return Err(EngineError::ElementDisabled);
            }
        }
        let frame = *authority.targets.get(visual_id).ok_or_else(|| {
            perception::error(
                "visual_target_not_observed",
                "Visual ID was not returned in this observation",
            )
        })?;
        if authority
            .capture
            .redacted_regions
            .iter()
            .any(|mask| perception_state::intersects(frame, *mask))
        {
            return Err(EngineError::SecureField);
        }
        #[cfg(target_os = "macos")]
        native::perception_validate_capture(&authority.capture, control)?;
        control.check_before_dispatch()?;
        Ok((
            [frame.x + frame.width / 2.0, frame.y + frame.height / 2.0],
            authority.window,
        ))
    }
}
