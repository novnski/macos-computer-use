    /// A focused text edit has one selected route and one consumed observation. A write that
    /// might have reached the app never causes a second write through another route.
    pub fn type_text(
        state: &StoredObservation,
        options: &TypeTextOptions,
        consume: impl FnOnce() -> Result<(), EngineError>,
        mut checkpoint: impl FnMut() -> Result<(), EngineError>,
    ) -> Result<ActionResult, EngineError> {
        let text_units = options.text.encode_utf16().count();
        if !(1..=100_000).contains(&text_units) {
            return Err(EngineError::InvalidInput(
                "text must contain 1 to 100000 UTF-16 units".to_string(),
            ));
        }
        // Line and tab semantics require the dedicated typed-key stage. AX can interpret these
        // as editing commands, so this stage accepts literal printable text only.
        if options.text.chars().any(char::is_control) {
            return Err(EngineError::UnsupportedTextCharacter);
        }
        let started = Instant::now();
        let focused = state
            .elements
            .iter()
            .find(|element| element.focused == Some(true))
            .ok_or(EngineError::NoFocusedElement)?;
        if options
            .expected_element_id
            .as_deref()
            .is_some_and(|id| id != focused.id)
        {
            return Err(EngineError::ElementChanged);
        }
        let target = validated_target(state, &focused.id)?;
        if target.observed.focused != Some(true) {
            return Err(EngineError::ElementChanged);
        }
        if target.observed.secure {
            return Err(EngineError::SecureField);
        }
        if !matches!(target.observed.role.as_deref(), Some("AXTextField" | "AXTextArea")) {
            return Err(EngineError::ValueTargetUnsupported);
        }
        type_focus_matches(&target.element, target.app.pid)?;
        let before = type_read_value(&target.element).ok_or(match options.mode {
            TypeTextMode::Replace => EngineError::ReplaceUnsupported,
            TypeTextMode::Insert => EngineError::ValueTargetUnsupported,
        })?;
        if target.observed.value_fingerprint != Some(type_value_fingerprint(&before)) {
            return Err(EngineError::ElementChanged);
        }
        let old_range = type_read_range(&target.element).ok_or(match options.mode {
            TypeTextMode::Replace => EngineError::ReplaceUnsupported,
            TypeTextMode::Insert => EngineError::ValueTargetUnsupported,
        })?;
        if target.observed.selected_text_range != Some(old_range) {
            return Err(EngineError::ElementChanged);
        }
        type_range_bytes(&before, old_range)?;
        let total_units = before.encode_utf16().count();
        let selection = if options.mode == TypeTextMode::Replace {
            if !before.is_empty() && !options.overwrite {
                return Err(EngineError::WouldReplaceContent);
            }
            TextRange { location: 0, length: total_units }
        } else {
            old_range
        };
        let (start, end) = type_range_bytes(&before, selection)?;
        let mut expected = String::with_capacity(before.len().saturating_add(options.text.len()));
        expected.push_str(&before[..start]);
        expected.push_str(&options.text);
        expected.push_str(&before[end..]);
        let caret = selection.location.checked_add(text_units).ok_or(EngineError::InvalidTextRange)?;
        let expected_range = TextRange { location: caret, length: 0 };
        let selected_attribute: AXAttribute<CFType> =
            AXAttribute::new(&CFString::from_static_string(kAXSelectedTextAttribute));
        let range_attribute: AXAttribute<CFType> =
            AXAttribute::new(&CFString::from_static_string(kAXSelectedTextRangeAttribute));
        let selection_settable = target.element.is_settable(&range_attribute)
            .map_err(|_| EngineError::AccessibilityRead("typing selection preflight failed".to_string()))?;
        if !selection_settable {
            return Err(if options.mode == TypeTextMode::Replace {
                EngineError::ReplaceUnsupported
            } else {
                EngineError::TextRouteUnavailable
            });
        }
        let ax_settable = target.element.is_settable(&selected_attribute)
            .map_err(|_| EngineError::AccessibilityRead("typing route preflight failed".to_string()))?;
        let value_settable = target.element.is_settable(&AXAttribute::value())
            .map_err(|_| EngineError::AccessibilityRead("typing route preflight failed".to_string()))?;
        let route = match options.text_route {
            TextRoute::Accessibility if ax_settable => TextDeliveryRoute::Accessibility,
            TextRoute::Value if value_settable => TextDeliveryRoute::Value,
            TextRoute::Auto if matches!(pointer_app_kind(&target.app), PointerAppKind::Chromium)
                && value_settable => TextDeliveryRoute::Value,
            TextRoute::Auto if ax_settable => TextDeliveryRoute::Accessibility,
            _ => return Err(EngineError::TextRouteUnavailable),
        };
        target.element.set_messaging_timeout(3.0)
            .map_err(|_| EngineError::ActionPreparation("typing timeout setup failed".to_string()))?;
        // The last pre-write check compares the whole readable value, selection and actual
        // AXFocusedUIElement. It cannot make concurrent edits atomic; any resulting mismatch
        // after dispatch remains an uncertain result and must be observed afresh.
        type_focus_matches(&target.element, target.app.pid)?;
        if type_read_value(&target.element).as_deref() != Some(before.as_str())
            || type_read_range(&target.element) != Some(old_range) {
            return Err(EngineError::ElementChanged);
        }
        consume()?;
        // Authority is spent. Re-resolve identity and read the live focused value/UTF-16
        // selection immediately before the first write. A failed read here cannot
        // establish that no write happened elsewhere, so never report a replayable refusal.
        let target = type_post_consume_target(state, &focused.id, &before, old_range)?;
        type_dispatched_checkpoint(target.app.pid, &mut checkpoint)?;
        let mut write_ok = true;
        match route {
            TextDeliveryRoute::Accessibility => {
                if options.mode == TypeTextMode::Replace {
                    write_ok = type_set_range(&target.element, &range_attribute, selection).is_ok();
                    if write_ok {
                        type_dispatched_checkpoint(target.app.pid, &mut checkpoint)?;
                        write_ok = type_focus_matches(&target.element, target.app.pid).is_ok()
                            && type_read_value(&target.element).as_deref() == Some(before.as_str())
                            && type_read_range(&target.element) == Some(selection);
                    }
                }
                if write_ok {
                    write_ok = target.element
                        .set_attribute(&selected_attribute, CFString::new(&options.text).into_CFType())
                        .is_ok();
                }
            }
            TextDeliveryRoute::Value => {
                write_ok = target.element.set_value(CFString::new(&expected).into_CFType()).is_ok();
                if write_ok {
                    type_dispatched_checkpoint(target.app.pid, &mut checkpoint)?;
                    write_ok = type_set_range(&target.element, &range_attribute, expected_range).is_ok();
                }
            }
        }
        // A timed-out AX set may arrive later. Poll only; never replay or switch route.
        let verified = type_verify_edit(&target.element, target.app.pid, &expected, expected_range)?;
        let mut result = action_result(target.app, &focused.id, "TypeText", started);
        result.typing = Some(TypingResult {
            mode: options.mode,
            route,
            verified,
            verification: if verified { TypingVerification::Exact } else { TypingVerification::Unconfirmed },
            replaced: (options.mode == TypeTextMode::Replace).then_some(ReplacedTextResult {
                previous_length: total_units,
            }),
        });
        if !verified {
            result.requires_observation = true;
            result.post_read_error = Some(if write_ok {
                "text_readback_unconfirmed"
            } else {
                "text_write_outcome_unknown"
            }.to_string());
        }
        if process_terminated(result.app.pid) {
            return Err(EngineError::AppTerminatedDuringInput);
        }
        Ok(result)
    }

    fn type_dispatched_checkpoint(
        pid: i32,
        checkpoint: &mut impl FnMut() -> Result<(), EngineError>,
    ) -> Result<(), EngineError> {
        if process_terminated(pid) {
            return Err(EngineError::AppTerminatedDuringInput);
        }
        let result = checkpoint();
        if process_terminated(pid) {
            return Err(EngineError::AppTerminatedDuringInput);
        }
        result
    }

    fn type_post_consume_target(
        state: &StoredObservation,
        element_id: &str,
        before: &str,
        old_range: TextRange,
    ) -> Result<ValidatedTarget, EngineError> {
        let pid = state.app.pid;
        if process_terminated(pid) {
            return Err(EngineError::AppTerminatedDuringInput);
        }
        let target = validated_target(state, element_id).map_err(|_| {
            if process_terminated(pid) {
                EngineError::AppTerminatedDuringInput
            } else {
                EngineError::TypeTextOutcomeUnknown
            }
        })?;
        let identity_matches = target.observed.focused == Some(true)
            && type_focus_matches(&target.element, pid).is_ok();
        let current_value = identity_matches.then(|| type_read_value(&target.element)).flatten();
        let unchanged = identity_matches
            && current_value.as_deref() == Some(before)
            && current_value
                .as_deref()
                .map(type_value_fingerprint)
                == target.observed.value_fingerprint
            && type_read_range(&target.element) == Some(old_range);
        if process_terminated(pid) {
            return Err(EngineError::AppTerminatedDuringInput);
        }
        if !unchanged {
            return Err(EngineError::TypeTextOutcomeUnknown);
        }
        Ok(target)
    }

    fn type_focus_matches(element: &AXUIElement, pid: i32) -> Result<(), EngineError> {
        let root = AXUIElement::application(pid);
        root.set_messaging_timeout(0.5)
            .map_err(|_| EngineError::AccessibilityRead("focus preflight failed".to_string()))?;
        let attribute: AXAttribute<CFType> =
            AXAttribute::new(&CFString::from_static_string(kAXFocusedUIElementAttribute));
        let focus = root.attribute(&attribute).ok()
            .and_then(|value| value.downcast::<AXUIElement>())
            .ok_or(EngineError::NoFocusedElement)?;
        // SAFETY: Both AXUIElements remain retained for the CFEqual call.
        if unsafe { CFEqual(focus.as_CFTypeRef(), element.as_CFTypeRef()) } == 0 {
            return Err(EngineError::ElementChanged);
        }
        Ok(())
    }

    fn type_read_value(element: &AXUIElement) -> Option<String> {
        element.value().ok()?.downcast::<CFString>().map(|value| value.to_string())
    }

    fn type_value_fingerprint(value: &str) -> u64 {
        use std::hash::{Hash, Hasher};
        let mut hash = std::collections::hash_map::DefaultHasher::new();
        value.hash(&mut hash);
        hash.finish()
    }

    fn type_read_range(element: &AXUIElement) -> Option<TextRange> {
        let attribute: AXAttribute<CFType> =
            AXAttribute::new(&CFString::from_static_string(kAXSelectedTextRangeAttribute));
        let value = element.attribute(&attribute).ok()?;
        let reference = value.as_CFTypeRef().cast_mut().cast() as AXValueRef;
        if unsafe { AXValueGetType(reference) } != kAXValueTypeCFRange { return None; }
        let mut range = CFRange::init(0, 0);
        let decoded = unsafe { AXValueGetValue(reference, kAXValueTypeCFRange, (&raw mut range).cast::<c_void>()) };
        if !decoded { return None; }
        Some(TextRange {
            location: usize::try_from(range.location).ok()?,
            length: usize::try_from(range.length).ok()?,
        })
    }

    fn type_range_bytes(value: &str, range: TextRange) -> Result<(usize, usize), EngineError> {
        let end_units = range.location.checked_add(range.length).ok_or(EngineError::InvalidTextRange)?;
        let boundary = |wanted: usize| {
            if wanted == 0 { return Some(0); }
            let mut units = 0;
            for (byte, scalar) in value.char_indices() {
                if units == wanted { return Some(byte); }
                units += scalar.len_utf16();
            }
            (units == wanted).then_some(value.len())
        };
        Ok((boundary(range.location).ok_or(EngineError::InvalidTextRange)?,
            boundary(end_units).ok_or(EngineError::InvalidTextRange)?))
    }

    fn type_set_range(element: &AXUIElement, attribute: &AXAttribute<CFType>, range: TextRange) -> Result<(), ()> {
        let location = isize::try_from(range.location).map_err(|_| ())?;
        let length = isize::try_from(range.length).map_err(|_| ())?;
        let native_range = CFRange::init(location, length);
        let reference = unsafe { AXValueCreate(kAXValueTypeCFRange, (&raw const native_range).cast::<c_void>()) };
        if reference.is_null() { return Err(()); }
        let value = unsafe { CFType::wrap_under_create_rule(reference.cast()) };
        element.set_attribute(attribute, value).map_err(|_| ())
    }

    struct PassiveTypeElement(AXUIElement);

    // SAFETY: AXUIElementRef is an immutable retained Core Foundation reference, and macOS AX
    // reads are thread-safe. This wrapper is moved to a worker that performs only reads; it has
    // no reference to the observation store, lease, or any AX write path.
    unsafe impl Send for PassiveTypeElement {}

    impl PassiveTypeElement {
        fn verify(self, pid: i32, expected: &str, selection: TextRange, deadline: Instant) -> bool {
            loop {
                if Instant::now() >= deadline {
                    return false;
                }
                if type_focus_matches(&self.0, pid).is_ok() {
                    if Instant::now() >= deadline {
                        return false;
                    }
                    if type_read_value(&self.0).as_deref() == Some(expected) {
                        if Instant::now() >= deadline {
                            return false;
                        }
                        if type_read_range(&self.0) == Some(selection) {
                            return Instant::now() < deadline;
                        }
                    }
                }
                let remaining = deadline.saturating_duration_since(Instant::now());
                if remaining.is_zero() {
                    return false;
                }
                std::thread::sleep(Duration::from_millis(25).min(remaining));
            }
        }
    }

    fn type_verify_edit(
        element: &AXUIElement,
        pid: i32,
        expected: &str,
        selection: TextRange,
    ) -> Result<bool, EngineError> {
        if process_terminated(pid) {
            return Err(EngineError::AppTerminatedDuringInput);
        }
        let deadline = Instant::now() + Duration::from_millis(900);
        let Some(permit) = super::SuccessorReadPermit::acquire() else {
            return if process_terminated(pid) {
                Err(EngineError::AppTerminatedDuringInput)
            } else {
                Ok(false)
            };
        };
        // This changes only the caller's AX messaging timeout, not the target app's text.
        let _ = element.set_messaging_timeout(0.25);
        let target = PassiveTypeElement(element.clone());
        let expected = expected.to_string();
        let (sender, receiver) = std::sync::mpsc::sync_channel(1);
        let spawned = std::thread::Builder::new()
            .name("mcu-type-readback-ax".to_string())
            .spawn(move || {
                let _permit = permit;
                let verified = target.verify(pid, &expected, selection, deadline);
                let _ = sender.send(verified);
            });
        if spawned.is_err() {
            return if process_terminated(pid) {
                Err(EngineError::AppTerminatedDuringInput)
            } else {
                Ok(false)
            };
        }
        loop {
            if process_terminated(pid) {
                return Err(EngineError::AppTerminatedDuringInput);
            }
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return Ok(false);
            }
            match receiver.recv_timeout(remaining.min(Duration::from_millis(25))) {
                Ok(verified) => {
                    if process_terminated(pid) {
                        return Err(EngineError::AppTerminatedDuringInput);
                    }
                    return Ok(verified && Instant::now() < deadline);
                }
                Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {}
                Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => {
                    return if process_terminated(pid) {
                        Err(EngineError::AppTerminatedDuringInput)
                    } else {
                        Ok(false)
                    };
                }
            }
        }
    }
