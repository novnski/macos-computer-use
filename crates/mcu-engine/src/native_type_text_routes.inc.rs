    pub(super) enum PreparedTypeText {
        Ax(PreparedAxTypeText),
        Keys(PreparedKeyTypeText),
    }

    pub(super) fn prepare_type_text(
        state: &StoredObservation,
        options: &TypeTextOptions,
    ) -> Result<PreparedTypeText, EngineError> {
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
            && matches!(options.text_route, TextRoute::Accessibility | TextRoute::Value)
        {
            return Err(EngineError::InvalidInput(
                "foreground typed text requires auto or keys route".to_string(),
            ));
        }
        let focused = type_observed_focus(state, options)?;
        if let Some(route) = type_key_route(state, options, focused)? {
            prepare_type_text_keys(state, options, focused, route).map(PreparedTypeText::Keys)
        } else {
            prepare_type_text_ax(state, options).map(PreparedTypeText::Ax)
        }
    }

    pub(super) fn execute_type_text(
        state: &StoredObservation,
        options: &TypeTextOptions,
        prepared: PreparedTypeText,
        before_dispatch: impl FnMut() -> Result<(), EngineError>,
        consume: impl FnOnce() -> Result<(), EngineError>,
        checkpoint: impl FnMut() -> Result<(), EngineError>,
    ) -> Result<ActionResult, EngineError> {
        match prepared {
            PreparedTypeText::Ax(prepared) => execute_type_text_ax(state, options, prepared, before_dispatch, consume, checkpoint),
            PreparedTypeText::Keys(prepared) => execute_type_text_keys(state, options, prepared, before_dispatch, consume, checkpoint),
        }
    }

    fn type_observed_focus<'a>(
        state: &'a StoredObservation,
        options: &TypeTextOptions,
    ) -> Result<&'a ObservedElement, EngineError> {
        let focused = state
            .elements
            .iter()
            .find(|element| {
                element.focused == Some(true)
                    && !matches!(element.role.as_deref(), Some("AXApplication" | "AXWindow"))
            })
            .ok_or(EngineError::NoFocusedElement)?;
        if options
            .expected_element_id
            .as_deref()
            .is_some_and(|id| id != focused.id)
        {
            return Err(EngineError::ElementChanged);
        }
        Ok(focused)
    }

    fn type_key_route(
        state: &StoredObservation,
        options: &TypeTextOptions,
        focused: &ObservedElement,
    ) -> Result<Option<TextDeliveryRoute>, EngineError> {
        let role = focused.role.as_deref();
        let has_line = options.text.contains(['\n', '\r']);
        let has_field_delimiter = has_line || options.text.contains('\t');
        let one_line = matches!(role, Some("AXTextField" | "AXComboBox" | "AXSearchField"));
        let text_area = role == Some("AXTextArea");
        let keys_requested = matches!(options.text_route, TextRoute::Keys)
            || (matches!(options.text_route, TextRoute::Auto)
                && matches!(options.delivery, KeyDelivery::ForegroundLease));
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
            } else if role == Some("AXLayoutArea") {
                // A focused canvas may need trusted keys, but only when both AX routes are
                // proven unavailable while authority is still unconsumed.
                let target = validated_target(state, &focused.id)?;
                if target.observed.secure {
                    return Err(EngineError::SecureField);
                }
                let selected = AXAttribute::new(&CFString::from_static_string(kAXSelectedTextAttribute));
                let ax_settable = target.element.is_settable(&selected)
                    .map_err(|_| EngineError::AccessibilityRead("canvas route preflight failed".to_string()))?;
                let value_settable = target.element.is_settable(&AXAttribute::value())
                    .map_err(|_| EngineError::AccessibilityRead("canvas route preflight failed".to_string()))?;
                if !ax_settable && !value_settable {
                    Ok(Some(TextDeliveryRoute::Keys))
                } else {
                    Err(EngineError::ValueTargetUnsupported)
                }
            } else {
                Ok(None)
            }
        } else {
            Ok(None)
        }
    }
