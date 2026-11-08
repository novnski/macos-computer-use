    pub fn perform_action(
        state: &StoredObservation,
        element_id: &str,
        action: ObservedAction,
        consume: impl FnOnce() -> Result<(), EngineError>,
    ) -> Result<ActionResult, EngineError> {
        let started = Instant::now();
        let target = validated_target(state, element_id)?;
        let element = target.element;
        let app = target.app;
        let action_name = action.ax_name();
        let native_action = CFString::from_static_string(action_name);
        let supported = element
            .action_names()
            .map_err(|error| EngineError::AccessibilityRead(error.to_string()))?
            .iter()
            .any(|candidate| candidate.to_string() == action_name);
        if !supported {
            return Err(EngineError::ActionUnsupported(action_name.to_string()));
        }
        element
            .set_messaging_timeout(3.0)
            .map_err(|error| EngineError::ActionPreparation(error.to_string()))?;
        // The authority is consumed only after every check that can prove no input was sent. The
        // store operation is atomic, so two concurrent attempts cannot both dispatch.
        consume()?;
        match element.perform_action(&native_action) {
            Ok(()) => Ok(action_result(app, element_id, action_name, started)),
            Err(error) if matches!(action, ObservedAction::Press)
                && precise_ax_code(&error) == kAXErrorCannotComplete => {
                // The AX request was attempted once but its effect is unknown. Do not replay.
                let mut result = action_result(app, element_id, action_name, started);
                result.late_action = Some(super::LateAction {
                    action: action_name.to_string(),
                    ax_error: kAXErrorCannotComplete,
                });
                result.outcome = Some("unknown".into());
                result.replay = Some(false);
                Ok(result)
            }
            Err(error) => Err(EngineError::AccessibilityActionOutcomeUnknown(error.to_string())),
        }
    }

    pub fn set_value(
        state: &StoredObservation,
        element_id: &str,
        text: &str,
        consume: impl FnOnce() -> Result<(), EngineError>,
        checkpoint: impl FnMut() -> Result<(), EngineError>,
    ) -> Result<ActionResult, EngineError> {
        if text.chars().count() > crate::SET_VALUE_TEXT_MAX_LENGTH {
            return Err(EngineError::InvalidInput(
                format!("text exceeds {} characters", crate::SET_VALUE_TEXT_MAX_LENGTH),
            ));
        }
        let started = Instant::now();
        let target = validated_target(state, element_id)?;
        if target.observed.secure {
            return Err(EngineError::SecureField);
        }
        if target.observed.role.as_deref() == Some("AXSlider") {
            return set_slider_value(state, target, element_id, text, started, consume, checkpoint);
        }
        if !matches!(
            target.observed.role.as_deref(),
            Some("AXTextField" | "AXTextArea")
        ) {
            return Err(ax_primitive_error(
                "unsupported_value_target",
                "Only supported text fields, text areas and numeric sliders can be set; nothing was sent.",
                false,
            ));
        }
        let settable = target
            .element
            .is_settable(&AXAttribute::value())
            .map_err(|error| EngineError::AccessibilityRead(error.to_string()))?;
        if !settable {
            return Err(EngineError::ValueTargetUnsupported);
        }
        target
            .element
            .set_messaging_timeout(3.0)
            .map_err(|error| EngineError::ActionPreparation(error.to_string()))?;
        consume()?;
        target
            .element
            .set_value(CFString::new(text).into_CFType())
            .map_err(|error| EngineError::AccessibilityActionOutcomeUnknown(error.to_string()))?;
        Ok(action_result(target.app, element_id, "AXSetValue", started))
    }

    pub fn select_text(
        state: &StoredObservation,
        options: &SelectTextOptions,
        consume: impl FnOnce() -> Result<(), EngineError>,
    ) -> Result<ActionResult, EngineError> {
        if options.text.is_empty() {
            return Err(EngineError::InvalidInput(
                "text must not be empty".to_string(),
            ));
        }
        if options.text.chars().count() > 100_000 {
            return Err(EngineError::InvalidInput(
                "text exceeds 100000 characters".to_string(),
            ));
        }
        if options
            .prefix
            .as_deref()
            .is_some_and(|value| value.chars().count() > 10_000)
            || options
                .suffix
                .as_deref()
                .is_some_and(|value| value.chars().count() > 10_000)
        {
            return Err(EngineError::InvalidInput(
                "prefix and suffix must not exceed 10000 characters".to_string(),
            ));
        }
        let started = Instant::now();
        let target = validated_target(state, &options.element_id)?;
        if target.observed.secure {
            return Err(EngineError::SecureField);
        }
        if !matches!(
            target.observed.role.as_deref(),
            Some("AXTextField" | "AXTextArea")
        ) {
            return Err(EngineError::ValueTargetUnsupported);
        }
        let value = target
            .observed
            .value
            .as_deref()
            .ok_or(EngineError::ValueTargetUnsupported)?;
        let prefix = options.prefix.as_deref().unwrap_or("");
        let suffix = options.suffix.as_deref().unwrap_or("");
        let sought = format!("{prefix}{}{suffix}", options.text);
        let mut matches = value.match_indices(&sought);
        let (matched_at, _) = matches.next().ok_or(EngineError::TextNotFound)?;
        if matches.next().is_some() {
            return Err(EngineError::AmbiguousText);
        }
        let text_at = matched_at + prefix.len();
        let mut location = value[..text_at].encode_utf16().count();
        let mut length = options.text.encode_utf16().count();
        match options.selection {
            TextSelection::Text => {}
            TextSelection::CursorBefore => length = 0,
            TextSelection::CursorAfter => {
                location = location.saturating_add(length);
                length = 0;
            }
        }
        let location = isize::try_from(location).map_err(|_| {
            EngineError::InvalidInput("selected-text location exceeds CFIndex".to_string())
        })?;
        let length = isize::try_from(length).map_err(|_| {
            EngineError::InvalidInput("selected-text length exceeds CFIndex".to_string())
        })?;
        let attribute: AXAttribute<CFType> =
            AXAttribute::new(&CFString::from_static_string(kAXSelectedTextRangeAttribute));
        let settable = target
            .element
            .is_settable(&attribute)
            .map_err(|error| EngineError::AccessibilityRead(error.to_string()))?;
        if !settable {
            return Err(EngineError::ValueTargetUnsupported);
        }
        target
            .element
            .set_messaging_timeout(3.0)
            .map_err(|error| EngineError::ActionPreparation(error.to_string()))?;
        let range = CFRange::init(location, length);
        // SAFETY: `range` remains alive through AXValueCreate; the create-rule result is wrapped
        // immediately and released by CFType on every later path.
        let reference =
            unsafe { AXValueCreate(kAXValueTypeCFRange, (&raw const range).cast::<c_void>()) };
        if reference.is_null() {
            return Err(EngineError::ActionPreparation(
                "AXValueCreate returned null".to_string(),
            ));
        }
        // SAFETY: AXValueCreate returns a retained Core Foundation object compatible with CFType.
        let range_value = unsafe { CFType::wrap_under_create_rule(reference.cast()) };
        consume()?;
        target
            .element
            .set_attribute(&attribute, range_value)
            .map_err(|error| EngineError::AccessibilityActionOutcomeUnknown(error.to_string()))?;
        Ok(action_result(
            target.app,
            &options.element_id,
            "AXSelectText",
            started,
        ))
    }

    pub fn insert_text(
        state: &StoredObservation,
        options: &InsertTextOptions,
        consume: impl FnOnce() -> Result<(), EngineError>,
    ) -> Result<ActionResult, EngineError> {
        if options.text.is_empty() {
            return Err(EngineError::InvalidInput(
                "text must not be empty".to_string(),
            ));
        }
        if options.text.chars().count() > 100_000 {
            return Err(EngineError::InvalidInput(
                "text exceeds 100000 characters".to_string(),
            ));
        }
        let started = Instant::now();
        let target = validated_target(state, &options.element_id)?;
        if target.observed.secure {
            return Err(EngineError::SecureField);
        }
        if !matches!(
            target.observed.role.as_deref(),
            Some("AXTextField" | "AXTextArea")
        ) || target.observed.selected_text_range.is_none()
        {
            return Err(EngineError::ValueTargetUnsupported);
        }
        let attribute: AXAttribute<CFType> =
            AXAttribute::new(&CFString::from_static_string(kAXSelectedTextAttribute));
        let settable = target
            .element
            .is_settable(&attribute)
            .map_err(|error| EngineError::AccessibilityRead(error.to_string()))?;
        if !settable {
            return Err(EngineError::ValueTargetUnsupported);
        }
        target
            .element
            .set_messaging_timeout(3.0)
            .map_err(|error| EngineError::ActionPreparation(error.to_string()))?;
        consume()?;
        target
            .element
            .set_attribute(&attribute, CFString::new(&options.text).into_CFType())
            .map_err(|error| EngineError::AccessibilityActionOutcomeUnknown(error.to_string()))?;
        Ok(action_result(
            target.app,
            &options.element_id,
            "AXInsertText",
            started,
        ))
    }

    struct ValidatedTarget {
        app: RunningApplication,
        element: AXUIElement,
        observed: ObservedElement,
    }

    fn validated_target(
        state: &StoredObservation,
        element_id: &str,
    ) -> Result<ValidatedTarget, EngineError> {
        if !permissions().accessibility {
            return Err(EngineError::AccessibilityNotAllowed);
        }
        let expected = state
            .elements
            .iter()
            .find(|element| element.id == element_id)
            .ok_or(EngineError::ElementNotObserved)?;
        if protected_observed_ancestor(&state.elements,element_id){return Err(EngineError::ProtectedTarget("system_dialog".into()));}
        let has_identity = [
            expected.identifier.as_deref(),
            expected.title.as_deref(),
            expected.description.as_deref(),
            (!expected.secure).then_some(expected.text.as_deref()).flatten(),
        ]
        .into_iter()
        .flatten()
        .any(|value| !value.trim().is_empty());
        let structural_scroll=state.structural_scroll_target.as_deref()==Some(element_id) && expected.role.as_deref()==Some("AXScrollArea") && state.selector_tree_complete && expected.parent_id.is_some() && expected.child_count>0;
        let unnamed_focused=state.allow_unnamed_focused && expected.focused==Some(true);
        if expected.frame.is_none() || !has_identity && !structural_scroll && !unnamed_focused {
            return Err(EngineError::ElementIdentityUnavailable);
        }
        let app = resolve_target(&AppTarget::Pid { pid: state.app.pid })?;
        if app.name != state.app.name || app.bundle_id != state.app.bundle_id {
            return Err(EngineError::ElementChanged);
        }
        let root = AXUIElement::application(app.pid);
        root.set_messaging_timeout(2.5)
            .map_err(|error| EngineError::AccessibilityRead(error.to_string()))?;
        let mut elements = Vec::with_capacity(state.options.limit.min(256));
        let mut validation_truncated = false;
        let mut selected = None;
        let deadline = Instant::now() + VALIDATION_BUDGET;
        let mut budget = NativeAxReadBudget::new(deadline);
        let mut seen = HashSet::new();
        let mut cancelled = None;
        {
            let mut traversal = Traversal {
                pid: app.pid,
                budget: &mut budget,
                options: &state.options,
                rows: &mut elements,
                truncated: &mut validation_truncated,
                wanted: if structural_scroll{None}else{Some(element_id)},
                selected: &mut selected,
                deadline,
                seen: &mut seen,
                prior_child_counts: None,
                control: None,
                cancelled: &mut cancelled,
            };
            for entry in observation_roots(&root) {
                visit(&entry, 0, None, &mut traversal);
                if traversal.selected.is_some() || traversal.rows.len() >= state.options.limit {
                    break;
                }
            }
        }
        if let Some(error) = cancelled {
            return Err(error);
        }
        if structural_scroll && (validation_truncated || !budget.structurally_complete() || !same_structural_scroll(state,&elements,element_id)){return Err(EngineError::ElementChanged);}
        if structural_scroll {selected=wait_retained_element(app.pid,element_id);}
        if protected_observed_ancestor(&elements,element_id){return Err(EngineError::ProtectedTarget("system_dialog".into()));}
        // A blocker's decision button that the bounded re-walk did not reach is revalidated from
        // its retained element, field by field like any other row (docs/features/blockers.md).
        let direct = !elements.iter().any(|element| element.id == element_id)
            && blocker_button_row(&state.elements, expected);
        if direct
            && let Some(retained) = wait_retained_element(app.pid, element_id)
            && let Some(mut row) = wait_event_element(app.pid, &retained)
        {
            row.parent_id.clone_from(&expected.parent_id);
            row.depth = expected.depth;
            elements.push(row);
            selected = Some(retained);
        }
        let current = elements
            .iter()
            .find(|element| element.id == element_id)
            .ok_or_else(|| pointer_element_changed(format!("gate=target_walk_absent;rows={};truncated={validation_truncated}", elements.len())))?;
        if current.role != expected.role
            || current.subrole != expected.subrole
            || current.identifier != expected.identifier
            || current.title != expected.title
            || current.description != expected.description
            || current.text != expected.text
            || current.secure != expected.secure
            || current.settable != expected.settable
            || current.value != expected.value
            || current.value_fingerprint != expected.value_fingerprint
            || current.selected_text_range != expected.selected_text_range
            || !same_frame(current.frame, expected.frame)
        {
            return Err(pointer_element_changed(format!("gate=target_walk;fields={}", pointer_changed_fields(current, expected))));
        }
        if current.enabled == Some(false) {
            return Err(EngineError::ElementDisabled);
        }
        if structural_scroll && (current.parent_id!=expected.parent_id || current.child_count!=expected.child_count || current.identity_hash!=expected.identity_hash){return Err(EngineError::ElementChanged);}
        let element = selected.ok_or_else(|| pointer_element_changed("gate=target_walk_unselected".to_string()))?;
        if unnamed_focused && !has_identity{
            type_focus_matches(&element,app.pid)?;
            let window=if current.role.as_deref()==Some("AXWindow"){element.clone()}else{element.window().or_else(|_|element.top_level_ui_element()).map_err(|_|EngineError::PointerWindowUnavailable)?};
            let observed=pointer_observed_window(state,&window)?;pointer_validate_window(state,&window,observed,false)?;
        }
        if state.batch_resize_window_check {
            batch_validate_resized_window(state, &element, current)?;
        }
        let gate = modal_gate(app.pid);
        if !gate.is_empty() {
            let (frame, in_sheet) = if direct {
                modal_gate_window(&state.elements, expected)
            } else {
                modal_gate_window(&elements, current)
            };
            let id = if current.role.as_deref() == Some("AXWindow") {
                topology_window_id(&element)
            } else {
                element.window().ok().and_then(|window| topology_window_id(&window))
            };
            if gate.blocks_element(frame.map(|frame| (id, frame)), in_sheet) {
                return Err(blocked_by_modal(&app));
            }
            if in_sheet && crate::settings_bundle(app.bundle_id.as_deref()) {
                settings_sheet_gate(&app, current.frame)?;
            }
        }
        Ok(ValidatedTarget {
            app,
            element,
            observed: current.clone(),
        })
    }

    fn action_result(
        app: RunningApplication,
        element_id: &str,
        action: &str,
        started: Instant,
    ) -> ActionResult {
        ActionResult {
            focus_guard_events:Vec::new(),
            app,
            element_id: element_id.to_string(),
            action: action.to_string(),
            dispatched: true,
            late_action: None,
            outcome: None,
            replay: None,
            requires_observation: true,
            observation_id: None,
            expires_in_ms: None,
            elements: None,
            truncated: None,
            intervention: None,
            foreground_lease: None,
            key_route: None,
            pointer_route: None,
            hover: None,
            scroll: None,
            slider: None,
            ax_scroll:None,
            context_menu:None,
            drag: None,
            typing: None,
            paste: None,
            substitutions: None,
            effect: None,
            post_read_error: None,
            difference: None,
            elapsed_ms: started.elapsed().as_secs_f64() * 1_000.0,
        }
    }

    fn observation_roots(root: &AXUIElement) -> Vec<AXUIElement> {
        let mut windows = root
            .windows()
            .ok()
            .map(|windows| {
                windows
                    .iter()
                    .map(|window| window.clone())
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        if !windows.is_empty() {
            // Same order as observe, so a slow window cannot hide an observed target behind it.
            main_windows_first(&mut windows, |focused| {
                if focused {
                    root.focused_window().ok()
                } else {
                    root.main_window().ok()
                }
            });
            return windows;
        }
        vec![
            root.focused_window()
                .or_else(|_| root.main_window())
                .unwrap_or_else(|_| root.clone()),
        ]
    }

    fn same_frame(current: Option<ElementFrame>, expected: Option<ElementFrame>) -> bool {
        let (Some(current), Some(expected)) = (current, expected) else {
            return false;
        };
        (current.x - expected.x).abs() <= 1.0
            && (current.y - expected.y).abs() <= 1.0
            && (current.width - expected.width).abs() <= 1.0
            && (current.height - expected.height).abs() <= 1.0
    }
