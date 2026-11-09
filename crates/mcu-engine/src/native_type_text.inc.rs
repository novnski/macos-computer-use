    /// Compatibility-only prior-text preview. All reads are passive, bounded and made only
    /// after the caller has checked observation ownership. Secure values never leave this worker.
    pub(super) fn compatibility_previous_text(
        state: &StoredObservation,
        element_id: &str,
        control: &RequestControl,
    ) -> Result<super::CompatibilityPreviousText, EngineError> {
        let state = state.clone();
        let element_id = element_id.to_owned();
        system_passive_read(control, Duration::from_millis(1500), move |control| {
            let target = validated_target(&state, &element_id)?;
            if target.observed.secure { return Err(EngineError::SecureField); }
            if target.observed.focused != Some(true) { return Err(EngineError::ElementChanged); }
            let ensure_non_secure = || match type_key_secure(&target.element) {
                TypeSecureStatus::Secure => Err(EngineError::SecureField),
                TypeSecureStatus::Unreadable => Err(EngineError::AccessibilityRead("text security status unavailable".into())),
                TypeSecureStatus::NonSecure => Ok(()),
            };
            ensure_non_secure()?;
            type_key_focus_matches(&target.element, target.app.pid)?;
            let value = type_read_value(&target.element).ok_or(EngineError::ReplaceUnsupported)?;
            ensure_non_secure()?;
            if target.observed.value_fingerprint != Some(type_value_fingerprint(&value)) {
                return Err(EngineError::ElementChanged);
            }
            objc2::rc::autoreleasepool(|_| {
                let value = NSString::from_str(&value);
                let mut position = 0;
                let mut count = 0;
                let mut text = String::new();
                let mut truncated = false;
                while position < value.length() {
                    if count % 128 == 0 { control.check_before_dispatch()?; }
                    let range = value.rangeOfComposedCharacterSequenceAtIndex(position);
                    if range.location != position || range.length == 0
                        || range.location.saturating_add(range.length) > value.length() {
                        return Err(EngineError::AccessibilityRead("invalid composed text range".into()));
                    }
                    if !truncated && count < 500 {
                        let part = value.substringWithRange(range).to_string();
                        if text.len().saturating_add(part.len()) <= 4096 {
                            text.push_str(&part);
                        } else { truncated = true; }
                    } else { truncated = true; }
                    position += range.length;
                    count += 1;
                }
                control.check_before_dispatch()?;
                Ok(super::CompatibilityPreviousText {
                    previous_text: text,
                    previous_length: count,
                    previous_truncated: truncated,
                })
            })
        })
    }

    pub(super) struct PreparedAxTypeText {
        started: Instant,
        focused_id: String,
        target: ValidatedTarget,
        before: String,
        old_range: TextRange,
        selection: TextRange,
        expected: String,
        expected_range: TextRange,
        text_units: usize,
        previous_units: usize,
        route: TextDeliveryRoute,
        focus_policy: TypeFocusPolicy,
    }

    /// D1 AX/value preflight remains a distinct route; it sends no input and can run before
    /// any optional foreground activation. Execution consumes authority exactly once.
    fn prepare_type_text_ax(
        state: &StoredObservation,
        options: &TypeTextOptions,
    ) -> Result<PreparedAxTypeText, EngineError> {
        let text_units = options.text.encode_utf16().count();
        if !(1..=100_000).contains(&text_units) {
            return Err(EngineError::InvalidInput(
                "text must contain 1 to 100000 UTF-16 units".to_string(),
            ));
        }
        // Explicit AX/value delivery treats only Tab/Return as literal control text. All
        // other controls are rejected before the observation can be consumed.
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
        let started = Instant::now();
        let focused = type_observed_focus(state, options.expected_element_id.as_deref())?;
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
        // Same focus proof as the Chromium key route: a background Chromium renderer may expose
        // no app AXFocusedUIElement, or only a focused AXGroup above the editor (macOS 27).
        // The exact observed editor must still report focus; other apps keep the exact app focus.
        let focus_policy = if matches!(pointer_app_kind_checked(&target.app), Some(PointerAppKind::Chromium)) {
            TypeFocusPolicy::ObservedDescendant
        } else {
            TypeFocusPolicy::AppFocusedElement
        };
        type_focus_for_policy(&target.element, target.app.pid, focus_policy)?;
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
            TextRoute::Auto if matches!(pointer_app_kind(&target.app)?, PointerAppKind::Chromium)
                && value_settable => TextDeliveryRoute::Value,
            TextRoute::Auto if ax_settable => TextDeliveryRoute::Accessibility,
            TextRoute::Keys => return Err(EngineError::TextRouteUnavailable),
            _ => return Err(EngineError::TextRouteUnavailable),
        };
        target.element.set_messaging_timeout(3.0)
            .map_err(|_| EngineError::ActionPreparation("typing timeout setup failed".to_string()))?;
        Ok(PreparedAxTypeText {
            started,
            focused_id: focused.id.clone(),
            target,
            before,
            old_range,
            selection,
            expected,
            expected_range,
            text_units,
            previous_units: total_units,
            route,
            focus_policy,
        })
    }

    fn execute_type_text_ax(
        state: &StoredObservation,
        options: &TypeTextOptions,
        prepared: PreparedAxTypeText,
        mut before_dispatch: impl FnMut() -> Result<(), EngineError>,
        consume: impl FnOnce() -> Result<(), EngineError>,
        mut checkpoint: impl FnMut() -> Result<(), EngineError>,
    ) -> Result<ActionResult, EngineError> {
        let PreparedAxTypeText {
            started, focused_id, target, before, old_range, selection, expected,
            expected_range, text_units, previous_units, route, focus_policy,
        } = prepared;
        let selected_attribute: AXAttribute<CFType> =
            AXAttribute::new(&CFString::from_static_string(kAXSelectedTextAttribute));
        let range_attribute: AXAttribute<CFType> =
            AXAttribute::new(&CFString::from_static_string(kAXSelectedTextRangeAttribute));
        // The last pre-write check compares the whole readable value, selection and actual
        // AXFocusedUIElement. It cannot make concurrent edits atomic; any resulting mismatch
        // after dispatch remains an uncertain result and must be observed afresh.
        type_focus_for_policy(&target.element, target.app.pid, focus_policy)?;
        if type_read_value(&target.element).as_deref() != Some(before.as_str())
            || type_read_range(&target.element) != Some(old_range) {
            return Err(EngineError::ElementChanged);
        }
        before_dispatch()?;
        consume()?;
        // Authority is spent. Re-resolve identity and read the live focused value/UTF-16
        // selection immediately before the first write. A failed read here cannot
        // establish that no write happened elsewhere, so never report a replayable refusal.
        let target = type_post_consume_target(
            state,
            TypePostconsumeExpectation {
                element_id: &focused_id,
                before: Some(&before),
                range: Some(old_range),
                focus_policy,
                window: None,
                foreground: false,
            },
            &mut checkpoint,
        )?;
        // NativeAxReadBudget resets the returned element's messaging timeout on Drop.
        // Set the bound again on this exact post-consume target before its first AX write.
        target.element.set_messaging_timeout(3.0)
            .map_err(|_| EngineError::TypeTextOutcomeUnknown)?;
        type_dispatched_checkpoint(target.app.pid, &mut checkpoint)?;
        let mut write_ok = true;
        let mut text_write_attempted = false;
        match route {
            TextDeliveryRoute::Accessibility => {
                if options.mode == TypeTextMode::Replace {
                    write_ok = type_set_range(&target.element, &range_attribute, selection).is_ok();
                    if write_ok {
                        type_dispatched_checkpoint(target.app.pid, &mut checkpoint)?;
                        // The selection write is already dispatched. Its verification must
                        // also be passive and bounded before any subsequent text write.
                        write_ok = type_verify_edit(
                            &target.element,
                            target.app.pid,
                            &before,
                            selection,
                            focus_policy,
                        )?;
                    }
                }
                if write_ok {
                    target.element.set_messaging_timeout(3.0)
                        .map_err(|_| EngineError::TypeTextOutcomeUnknown)?;
                    type_dispatched_checkpoint(target.app.pid, &mut checkpoint)?;
                    text_write_attempted = true;
                    write_ok = target.element
                        .set_attribute(&selected_attribute, CFString::new(&options.text).into_CFType())
                        .is_ok();
                }
            }
            TextDeliveryRoute::Value => {
                text_write_attempted = true;
                write_ok = target.element.set_value(CFString::new(&expected).into_CFType()).is_ok();
                if write_ok {
                    type_dispatched_checkpoint(target.app.pid, &mut checkpoint)?;
                    write_ok = type_set_range(&target.element, &range_attribute, expected_range).is_ok();
                }
            }
            _ => return Err(EngineError::TypeTextOutcomeUnknown),
        }
        // A timed-out AX set may arrive later. Poll only; never replay or switch route.
        let readback = type_verify_edit_result_mode(
            &target.element,
            target.app.pid,
            &expected,
            expected_range,
            focus_policy,
            Some(&before),
            (false, options.disable_substitutions),
        )?;
        let verified = readback.verified;
        let mut result = action_result(target.app, &focused_id, "TypeText", started);
        result.typing = Some(TypingResult {
            mode: options.mode,
            route,
            verified,
            verification: if verified { TypingVerification::Exact } else { TypingVerification::Unconfirmed },
            total_utf16_units: text_units,
            posted_utf16_units: if text_write_attempted { text_units } else { 0 },
            confirmed_utf16_units: if verified { text_units } else { 0 },
            segments_posted: usize::from(text_write_attempted),
            control_keys_posted: 0,
            focus_transitions: 0,
            replaced: (options.mode == TypeTextMode::Replace).then_some(ReplacedTextResult {
                previous_length: previous_units,
                compatibility: None,
            }),
        });
        if !verified {
            result.requires_observation = true;
            // A positive, changed readback proves this did not insert the requested value.
            // Only a bounded, non-secure difference may leave through the requested result.
            let substituted = options.disable_substitutions && text_write_attempted && readback.changed;
            if substituted { result.difference = readback.difference; }
            result.post_read_error = Some(if substituted {
                "substitutions_applied"
            } else if write_ok {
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
