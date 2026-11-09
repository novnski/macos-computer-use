impl LocalEngine {
    fn revalidate_capture_for_dispatch(
        &self,
        stored: &StoredObservation,
        control: &RequestControl,
    ) -> Result<(), EngineError> {
        if stored.authority_kind != ObservationAuthorityKind::Capture {
            return Ok(());
        }
        if stored.owner_session != control.session_id() || stored.capture_space.is_none() {
            return Err(EngineError::StaleObservation);
        }
        let capture = self.perception.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
            .visual.get(&stored.authority_family)
            .filter(|visual| visual.owner == control.session_id())
            .map(|visual| visual.capture.clone())
            .ok_or(EngineError::StaleObservation)?;
        #[cfg(target_os = "macos")]
        native::perception_validate_capture(&capture, control)?;
        #[cfg(not(target_os = "macos"))]
        let _ = capture;
        self.require_operator(control, &stored.app)?;
        self.interventions.validate(&stored.intervention)?;
        control.check_before_dispatch()
    }
    /// Verify the action's just-returned paired observation/capture family before publication.
    pub(crate) fn validate_action_capture_pair(
        &self,
        observation_id: &str,
        image: &PerceptionImage,
        dispatched: bool,
        control: &RequestControl,
    ) -> Result<(), EngineError> {
        if image.capture_id == observation_id {
            return Err(EngineError::StaleObservation);
        }
        let mut store = self.observation_store();
        let stored = store.get_for_pixel(observation_id, control.session_id())?;
        let alias = store.get_for_pixel(&image.capture_id, control.session_id())?;
        if stored.authority_kind != ObservationAuthorityKind::Observation
            || alias.authority_kind != ObservationAuthorityKind::Capture
            || alias.authority_family != stored.authority_family
            || alias.capture_space != Some((image.pixel_width, image.pixel_height))
        {
            return Err(EngineError::StaleObservation);
        }
        drop(store);
        self.require_operator(control, &stored.app)?;
        self.interventions.validate(&stored.intervention)?;
        if dispatched { control.check_after_dispatch()?; } else { control.check_before_dispatch()?; }
        let visual = {
            let state = self.perception.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
            state.visual.get(observation_id).filter(|visual| {
                visual.owner == control.session_id()
                    && visual.capture_space.is_none()
                    && visual.generation == state.generation
                    && visual.capture.window_id == image.window_id
                    && visual.capture.frame == image.bounds
                    && state.retained.get(control.session_id()).is_some_and(|retained| {
                        retained.id == image.capture_id
                            && Arc::ptr_eq(&retained.capture, &visual.capture)
                    })
            }).cloned().ok_or(EngineError::StaleObservation)?
        };
        #[cfg(target_os = "macos")]
        native::perception_validate_capture(&visual.capture, control)?;
        self.require_operator(control, &stored.app)?;
        self.interventions.validate(&stored.intervention)?;
        if dispatched { control.check_after_dispatch()?; } else { control.check_before_dispatch()?; }
        // Neither ID has been returned. Hold store then perception while checking both
        // records still name this capture; audit this lock order with all callers.
        let mut store = self.observation_store();
        let current_observation = store.get_for_pixel(observation_id, control.session_id())?;
        let current_capture = store.get_for_pixel(&image.capture_id, control.session_id())?;
        let state = self.perception.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        let valid = current_observation.authority_kind == ObservationAuthorityKind::Observation
            && current_capture.authority_kind == ObservationAuthorityKind::Capture
            && current_capture.authority_family == current_observation.authority_family
            && current_capture.capture_space == Some((image.pixel_width, image.pixel_height))
            && state.visual.get(observation_id).is_some_and(|current| {
            current.owner == control.session_id()
                && current.generation == state.generation
                && Arc::ptr_eq(&current.capture, &visual.capture)
                && state.retained.get(control.session_id()).is_some_and(|retained| {
                    retained.id == image.capture_id
                        && Arc::ptr_eq(&retained.capture, &visual.capture)
                })
        });
        if !valid {
            return Err(EngineError::StaleObservation);
        }
        Ok(())
    }
    #[expect(dead_code, reason = "Reserved visual-to-element adapter; no public dispatch uses it yet")]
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
        if let Some(mut authority) = authority {
            if authority.capture.app.pid != stored.app.pid
                || authority.capture.app.bundle_id != stored.app.bundle_id
            {
                return Err(EngineError::StaleObservation);
            }
            #[cfg(target_os = "macos")]
            native::perception_validate_capture(&authority.capture, control)?;
            {
                let mut store = self.observation_store();
                let destination = store.active.get_mut(to).ok_or(EngineError::StaleObservation)?;
                if destination.owner_session != control.session_id() || destination.created != stored.created {
                    return Err(EngineError::StaleObservation);
                }
                if authority.authority_mode == ObservationAuthorityMode::RetainedElementsOnly {
                    if destination.authority_mode != ObservationAuthorityMode::RetainedElementsOnly {
                        return Err(EngineError::StaleObservation);
                    }
                    destination.restrict_to_identities(&authority.authority_identities)?;
                }
                if destination.authority_mode == ObservationAuthorityMode::RetainedElementsOnly {
                    authority.authority_mode = destination.authority_mode;
                    authority.authority_identities = destination.identities();
                    authority.targets.clear();
                    authority.intents.clear();
                }
            }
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
        let stored = self.observation_store().get_for_pixel(observation_id, control.session_id())?;
        stored.require_coordinate_authority()?;
        if stored.authority_kind == ObservationAuthorityKind::Observation {
            return Ok(None);
        }
        let visual_id = stored.authority_family.as_str();
        let authority = self
            .perception
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .visual_for_session(visual_id, control.session_id());
        let Some(authority) = authority else { return Err(EngineError::StaleObservation); };
        let capture_space = stored.capture_space;
        let Some((width, height)) = capture_space else {
            return Err(EngineError::StaleObservation);
        };
        let frame = authority.capture.frame;
        if !x.is_finite()
            || !y.is_finite()
            || x < 0.0
            || y < 0.0
            || x >= f64::from(width)
            || y >= f64::from(height)
        {
            // This is only a diagnostic from the already owner-bound capture. Never map or
            // dispatch the refused point, and do not consume its capture authority.
            let geometry = [frame.x, frame.y, frame.width, frame.height]
                .iter().all(|value| value.is_finite())
                && frame.width > 0.0 && frame.height > 0.0 && width > 0 && height > 0;
            let mut message = format!(
                "Point is outside the returned screenshot's {width}x{height} pixel space; nothing was sent."
            );
            if geometry {
                let sx = f64::from(width) / frame.width;
                let sy = f64::from(height) / frame.height;
                if sx.is_finite() && sy.is_finite() {
                    message.push_str(&format!(" The image has {sx:.3} x {sy:.3} pixels per point."));
                    if x.is_finite() && y.is_finite()
                        && x >= frame.x && x < frame.x + frame.width
                        && y >= frame.y && y < frame.y + frame.height
                    {
                        let px = ((x - frame.x) * sx).round();
                        let py = ((y - frame.y) * sy).round();
                        if px >= 0.0 && px < f64::from(width) && py >= 0.0 && py < f64::from(height) {
                            message.push_str(&format!(
                                " If these are screen points, their location is pixel ({px:.0}, {py:.0})."
                            ));
                        }
                    }
                }
            }
            return Err(perception::error("outside_app_window", &message));
        }
        self.require_operator(control, &stored.app)?;
        self.interventions.validate(&stored.intervention)?;
        #[cfg(target_os = "macos")]
        native::perception_validate_capture(&authority.capture, control)?;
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
            let state = self
                .perception
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            let owned = state
                .visual
                .get(observation_id)
                .is_some_and(|value| value.owner == control.session_id());
            match state.visual_for_session(observation_id, control.session_id()) {
                Some(authority) => authority,
                // Another session's newer capture of this window superseded these pixels.
                None if owned => return Err(EngineError::StaleObservation),
                None => return Err(visual_target_refusal(visual_id, "unavailable")),
            }
        };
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
        let frame = *authority
            .targets
            .get(visual_id)
            .ok_or_else(|| visual_target_refusal(visual_id, "unknown"))?;
        if authority
            .capture
            .redacted_regions
            .iter()
            .any(|mask| perception_state::intersects(frame, *mask))
        {
            return Err(EngineError::SecureField);
        }
        #[cfg(target_os = "macos")]
        native::perception_validate_capture(&authority.capture, control).map_err(|failure| {
            if failure.code() == "observation_changed" {
                visual_target_refusal(visual_id, "stale")
            } else {
                failure
            }
        })?;
        control.check_before_dispatch()?;
        Ok((
            [frame.x + frame.width / 2.0, frame.y + frame.height / 2.0],
            authority.window,
        ))
    }
}

// Documented per-source refusal codes (docs/features/ocr.md 21-23, marks.md 26-27):
// text ids are `t<hex>`, mark ids `m<n>`; anything else keeps the generic visual code.
fn visual_target_refusal(visual_id: &str, kind: &str) -> EngineError {
    let text = visual_id.starts_with('t');
    let mark = visual_id.starts_with('m');
    let (code, message) = match (kind, text, mark) {
        ("unavailable", true, _) => ("text_target_unavailable", "This observation has no recognized text. Call macos_read_text (or macos_observe with text: \"ocr\") and use its observationId."),
        ("unavailable", _, true) => ("mark_target_unavailable", "This observation has no marks. Observe with marks and use that observationId."),
        ("unknown", true, _) => ("unknown_text_target", "Text id is not in this observation. Read text again and choose an id from that result."),
        ("unknown", _, true) => ("unknown_mark", "Mark id is not in this observation. Observe again and choose a mark from that result."),
        ("stale", true, _) => ("text_target_stale", "The window moved, resized or closed since its text was read. Nothing was sent; read text again before clicking."),
        ("stale", _, true) => ("mark_target_stale", "The window moved, resized or closed since the marks were captured. Nothing was sent; observe again before clicking."),
        ("unavailable", ..) => ("visual_target_not_observed", "No visual targets belong to this session and observation"),
        _ => ("visual_target_not_observed", "Visual ID was not returned in this observation"),
    };
    perception::error(code, message)
}
