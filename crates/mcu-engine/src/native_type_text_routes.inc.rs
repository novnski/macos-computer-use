    pub(super) enum PreparedTypeText {
        Ax(PreparedAxTypeText),
        Keys(PreparedKeyTypeText),
    }

    pub(super) struct SendPreparedTypeText(PreparedTypeText);

    // SAFETY: preparation only creates retained AX/CG references and immutable request plans.
    // The prepared value is moved exactly once through a channel; the worker never activates,
    // consumes, posts an event or writes AX text, and the caller alone executes it in time.
    unsafe impl Send for SendPreparedTypeText {}

    pub(super) fn prepare_type_text(
        state: &StoredObservation,
        options: &TypeTextOptions,
    ) -> Result<SendPreparedTypeText, EngineError> {
        let text_units = options.text.encode_utf16().count();
        if !(1..=100_000).contains(&text_units) {
            return Err(EngineError::InvalidInput(
                "text must contain 1 to 100000 UTF-16 units".to_string(),
            ));
        }
        if options
            .text
            .chars()
            .any(|scalar| scalar.is_control() && !matches!(scalar, '\t' | '\n' | '\r'))
        {
            return Err(EngineError::UnsupportedTextCharacter);
        }
        if process_terminated(state.app.pid) {
            return Err(EngineError::ApplicationNotFound);
        }
        if matches!(options.delivery, KeyDelivery::ForegroundLease)
            && !options.disable_substitutions
            && matches!(options.text_route, TextRoute::Accessibility | TextRoute::Value)
        {
            return Err(EngineError::InvalidInput(
                "foreground typed text requires auto or keys route".to_string(),
            ));
        }
        let focused = type_observed_focus(state, options.expected_element_id.as_deref())?;
        let prepared = if let Some(route) = type_key_route(options, focused)? {
            prepare_type_text_keys(state, options, focused, route).map(PreparedTypeText::Keys)
        } else {
            prepare_type_text_ax(state, options).map(PreparedTypeText::Ax)
        }?;
        Ok(SendPreparedTypeText(prepared))
    }

    pub(super) fn execute_type_text(
        state: &StoredObservation,
        options: &TypeTextOptions,
        prepared: SendPreparedTypeText,
        before_dispatch: impl FnMut() -> Result<(), EngineError>,
        consume: impl FnOnce() -> Result<(), EngineError>,
        checkpoint: impl FnMut() -> Result<(), EngineError>,
    ) -> Result<ActionResult, EngineError> {
        match prepared.0 {
            PreparedTypeText::Ax(prepared) => execute_type_text_ax(state, options, prepared, before_dispatch, consume, checkpoint),
            PreparedTypeText::Keys(prepared) => execute_type_text_keys(state, options, prepared, before_dispatch, consume, checkpoint),
        }
    }

    fn type_observed_focus<'a>(
        state: &'a StoredObservation,
        expected_element_id: Option<&str>,
    ) -> Result<&'a ObservedElement, EngineError> {
        let eligible = |element: &&ObservedElement| {
            element.focused == Some(true)
                && !matches!(element.role.as_deref(), Some("AXApplication" | "AXWindow" | "AXSheet"))
        };
        if let Some(id) = expected_element_id {
            // A focused container may precede a focused text descendant in Chromium's AX
            // traversal. A pin selects only its exact observed row, never that container.
            return state.elements.iter()
                .find(|element| element.id == id)
                .filter(eligible)
                .ok_or(EngineError::ElementChanged);
        }
        let focused_rows = || state.elements.iter().filter(eligible);
        focused_rows()
            .find(|row| matches!(row.role.as_deref(), Some(
                "AXTextField" | "AXTextArea" | "AXComboBox" | "AXSearchField" | "AXCell" | "AXLayoutArea"
            )))
            .or_else(|| focused_rows().find(|row| row.role.as_deref() != Some("AXWebArea")))
            .or_else(|| focused_rows().next())
            .ok_or(EngineError::NoFocusedElement)
    }

    fn type_key_route(
        options: &TypeTextOptions,
        focused: &ObservedElement,
    ) -> Result<Option<TextDeliveryRoute>, EngineError> {
        let role = focused.role.as_deref();
        let has_line = options.text.contains(['\n', '\r']);
        let has_field_delimiter = has_line || options.text.contains('\t');
        let one_line = matches!(role, Some("AXTextField" | "AXComboBox" | "AXSearchField" | "AXCell"));
        let text_area = role == Some("AXTextArea");
        // The substitution-safe auto route prefers observed AX insertion even in front.
        // Explicit keys and controls needing physical key semantics retain the D2 route.
        if options.disable_substitutions
            && matches!(options.text_route, TextRoute::Auto)
            && matches!(role, Some("AXTextField" | "AXTextArea"))
            && !has_field_delimiter
        {
            return Ok(None);
        }
        let keys_requested = matches!(options.text_route, TextRoute::Keys)
            || (matches!(options.text_route, TextRoute::Auto)
                && typing_foreground_trusted(options.delivery));
        if keys_requested {
            Ok(Some(if one_line && has_field_delimiter {
                TextDeliveryRoute::KeysFields
            } else if text_area && has_line {
                TextDeliveryRoute::KeysLines
            } else {
                TextDeliveryRoute::Keys
            }))
        } else if matches!(options.text_route, TextRoute::Auto) {
            if one_line && has_field_delimiter {
                Ok(Some(TextDeliveryRoute::KeysFields))
            } else if text_area && has_line {
                Ok(Some(TextDeliveryRoute::KeysLines))
            } else if text_area && options.text.contains('\t') {
                Ok(Some(TextDeliveryRoute::Keys))
            } else if matches!(role, Some("AXComboBox" | "AXSearchField" | "AXCell")) {
                // D1 AX/value explicitly excludes these text-like roles; choose the key
                // route while still unconsumed, never after an attempted AX write.
                Ok(Some(TextDeliveryRoute::Keys))
            } else if role == Some("AXLayoutArea") {
                // D1 AX/value excludes this role even if it advertises a settable no-op AX
                // attribute. Choose keys before consumption; the key preflight still refuses
                // secure, stale, disabled or unobserved targets.
                Ok(Some(TextDeliveryRoute::Keys))
            } else {
                Ok(None)
            }
        } else {
            Ok(None)
        }
    }

    /// Compatibility typing uses the same focused-editor selection as the typed-text route.
    /// This is a passive proof only; preparation repeats identity, security, value and range
    /// checks before consumption. Generic key commands retain their separate focus policy.
    pub(super) fn focused_type_target_id(
        state: &StoredObservation,
        control: &RequestControl,
    ) -> Result<String, EngineError> {
        if !matches!(pointer_app_kind_checked(&state.app), Some(PointerAppKind::Chromium)) {
            return focused_target_id(state, control);
        }
        let state = state.clone();
        system_passive_read(control, Duration::from_millis(1_300), move |_| {
            let focused = type_observed_focus(&state, None)?;
            let target = validated_target(&state, &focused.id)?;
            type_key_focus_matches(&target.element, target.app.pid)?;
            Ok(focused.id.clone())
        })
    }
