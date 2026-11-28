    fn type_text_difference(expected: &str, actual: &str) -> serde_json::Value {
        objc2::rc::autoreleasepool(|_| {
            const MAX_UNITS: usize = 100_000;
            const MAX_SEGMENT_BYTES: usize = 4096;
            let expected = NSString::from_str(expected);
            let actual = NSString::from_str(actual);
            if expected.length() > MAX_UNITS || actual.length() > MAX_UNITS {
                return serde_json::json!({"unavailable":"difference_too_large"});
            }
            let ranges = |value: &NSString| {
                let mut result = Vec::new();
                let mut position = 0;
                while position < value.length() {
                    let range = value.rangeOfComposedCharacterSequenceAtIndex(position);
                    if range.location != position || range.length == 0
                        || range.location.saturating_add(range.length) > value.length() {
                        return None;
                    }
                    position += range.length;
                    result.push(range);
                }
                Some(result)
            };
            let (Some(e), Some(a)) = (ranges(&expected), ranges(&actual)) else {
                return serde_json::json!({"unavailable":"difference_invalid"});
            };
            let equal = |er: objc2_foundation::NSRange, ar: objc2_foundation::NSRange| {
                expected.substringWithRange(er).precomposedStringWithCanonicalMapping().to_string()
                    == actual.substringWithRange(ar).precomposedStringWithCanonicalMapping().to_string()
            };
            let mut prefix = 0;
            while prefix < e.len().min(a.len()) && equal(e[prefix], a[prefix]) { prefix += 1; }
            let mut suffix = 0;
            while suffix < e.len().min(a.len()) - prefix
                && equal(e[e.len() - 1 - suffix], a[a.len() - 1 - suffix]) { suffix += 1; }
            let preview = |value: &NSString, ranges: &[objc2_foundation::NSRange]| {
                let mut text = String::new();
                for range in ranges.iter().take(200) {
                    let part = value.substringWithRange(*range).to_string();
                    if text.len().saturating_add(part.len()) > MAX_SEGMENT_BYTES { break; }
                    text.push_str(&part);
                }
                text
            };
            serde_json::json!({
                "offset": prefix,
                "expected": preview(&expected, &e[prefix..e.len()-suffix]),
                "actual": preview(&actual, &a[prefix..a.len()-suffix]),
                "expectedLength": e.len(), "actualLength": a.len(),
            })
        })
    }

    fn type_protected_key_stability(
        element: &AXUIElement,
        pid: i32,
        expected: &str,
        selection: TextRange,
        focus_policy: TypeFocusPolicy,
        prior: Option<&str>,
        checkpoint: &mut impl FnMut() -> Result<(), EngineError>,
    ) -> Result<TypeEditVerification, EngineError> {
        // Existing AppKit views can apply substitutions after an initially exact read.
        // Sample for 750 ms while the guard remains active; never repeat dispatched input.
        let stable_until = Instant::now() + Duration::from_millis(750);
        loop {
            type_dispatched_checkpoint(pid, checkpoint)?;
            let sample = type_verify_edit_result_mode(
                element, pid, expected, selection, focus_policy, prior, (true, true),
            )?;
            type_dispatched_checkpoint(pid, checkpoint)?;
            if !sample.verified || Instant::now() >= stable_until {
                return Ok(sample);
            }
            std::thread::sleep(
                Duration::from_millis(100)
                    .min(stable_until.saturating_duration_since(Instant::now())),
            );
        }
    }

    fn execute_type_text_keys(
        state: &StoredObservation,
        options: &TypeTextOptions,
        prepared: PreparedKeyTypeText,
        mut before_dispatch: impl FnMut() -> Result<(), EngineError>,
        consume: impl FnOnce() -> Result<(), EngineError>,
        mut checkpoint: impl FnMut() -> Result<(), EngineError>,
    ) -> Result<ActionResult, EngineError> {
        let PreparedKeyTypeText {
            started, focused_id, target, window, plan, before, old_range, selection,
            previous_units, focus_policy, grid_cell, grid_table, route,
        } = prepared;
        let pid = state.app.pid;
        // The optional lease is active. Only an in-deadline passive revalidation of the
        // original observed control and window may authorize consumption.
        let _refreshed = type_preconsume_key_target(
            state,
            TypePreconsumeKeyExpectation {
                focused_id: &focused_id,
                prior: &target.element,
                window: &window,
                before: before.as_deref(),
                range: old_range,
                focus_policy,
                foreground: typing_foreground_trusted(options.delivery),
            },
            &mut before_dispatch,
        )?;
        consume()?;
        let target = type_post_consume_target(
            state,
            TypePostconsumeExpectation {
                element_id: &focused_id,
                before: before.as_deref(),
                range: old_range,
                focus_policy,
                window: Some(&window),
                foreground: typing_foreground_trusted(options.delivery),
            },
            &mut checkpoint,
        )?;
        type_dispatched_checkpoint(pid, &mut checkpoint)?;
        let mut progress = TypeKeyProgress::new(plan.total_source_units);
        let front_before = super::app_activation::frontmost_pid();
        let result_context = TypeKeyResultContext {
            state, options, focused_id: &focused_id, route, previous_units, started, front_before,
        };
        let finish = |progress: &TypeKeyProgress, verified: bool, error: Option<&'static str>| {
            result_context.finish(progress, verified, error)
        };

        if options.mode == TypeTextMode::Replace {
            let Some(all) = selection else {
                return Ok(finish(&progress, false, Some("replace_selection_unconfirmed")));
            };
            target.element.set_messaging_timeout(3.0)
                .map_err(|_| EngineError::TypeTextOutcomeUnknown)?;
            type_dispatched_checkpoint(pid, &mut checkpoint)?;
            let attribute: AXAttribute<CFType> =
                AXAttribute::new(&CFString::from_static_string(kAXSelectedTextRangeAttribute));
            if type_set_range(&target.element, &attribute, all).is_err() {
                return Ok(finish(&progress, false, Some("replace_selection_unconfirmed")));
            }
            type_dispatched_checkpoint(pid, &mut checkpoint)?;
            let Some(prior) = before.as_deref() else {
                return Ok(finish(&progress, false, Some("replace_selection_unconfirmed")));
            };
            if !type_verify_edit(&target.element, pid, prior, all, focus_policy)? {
                return Ok(finish(&progress, false, Some("replace_selection_unconfirmed")));
            }
        }
        let mut current = TypeFocusSnapshot {
            element: target.element.clone(),
            value: before,
            range: selection,
            grid_cell,
            grid_table,
        };
        let origin_element = current.element.clone();
        let origin_is_ax_cell = target.observed.role.as_deref() == Some("AXCell");
        let origin_grid_table = current.grid_table.clone();
        let mut focus_changed_from_origin = false;
        let mut needs_focus_recheck = false;
        let step_count = plan.steps.len();
        for (index, step) in plan.steps.into_iter().enumerate() {
            let last = index + 1 == step_count;
            if needs_focus_recheck {
                match type_focus_read(pid, &window, TypeFocusReadRequest::Recheck {
                    element: &current.element, value: current.value.as_deref(), range: current.range,
                }, focus_policy,
                    Duration::from_millis(300), &mut checkpoint)? {
                    TypeFocusRead::Settled(next) if (unsafe {
                        CFEqual(next.element.as_CFTypeRef(), current.element.as_CFTypeRef())
                    }) != 0 => {
                        current = next;
                        needs_focus_recheck = false;
                    }
                    TypeFocusRead::Secure => return Ok(finish(&progress, false, Some("secure_field"))),
                    _ => return Ok(finish(&progress, false, Some("focus_unconfirmed"))),
                }
            }
            match step {
                PreparedTypeKeyStep::Run(run) => {
                    let expected = type_key_expected(current.value.as_deref(), current.range, &run.text);
                    for event in run.events {
                        let units = event.source_units;
                        type_key_post_event(event, pid, typing_effective_delivery(options.delivery), &mut checkpoint)?;
                        progress.posted_utf16_units += units;
                    }
                    progress.segments_posted += 1;
                    if matches!(route, TextDeliveryRoute::KeysFields) && !last && current.grid_cell {
                        let proof = TypeRunProof {
                            same_value: expected.as_ref().map(|value| value.0.clone()),
                            same_range: expected.as_ref().map(|value| value.1),
                            new_editor_text: run.text,
                            new_editor_allowed: current.grid_cell,
                        };
                        match type_focus_read(pid, &window, TypeFocusReadRequest::Settle {
                            baseline: Some(&current.element), run_proof: Some(proof),
                        },
                            focus_policy, Duration::from_millis(500), &mut checkpoint)? {
                            TypeFocusRead::Settled(next) => {
                                if options.disable_substitutions {
                                    let (Some(value), Some(range)) = (next.value.as_deref(), next.range) else {
                                        return Ok(finish(&progress, false, Some("text_readback_unconfirmed")));
                                    };
                                    let stable = type_protected_key_stability(
                                        &next.element, pid, value, range, focus_policy,
                                        current.value.as_deref(), &mut checkpoint,
                                    )?;
                                    if !stable.verified {
                                        let mut result = finish(&progress, false, Some(if stable.changed { "substitutions_applied" } else { "text_readback_unconfirmed" }));
                                        if stable.changed { result.difference = stable.difference; }
                                        return Ok(result);
                                    }
                                }
                                if (unsafe {
                                    CFEqual(next.element.as_CFTypeRef(), current.element.as_CFTypeRef())
                                }) == 0 {
                                    progress.focus_transitions += 1;
                                    focus_changed_from_origin = true;
                                }
                                progress.confirmed_utf16_units += run.source_units;
                                current = next;
                                needs_focus_recheck = true;
                            }
                            TypeFocusRead::Secure => return Ok(finish(&progress, false, Some("secure_field"))),
                            _ => return Ok(finish(&progress, false, Some("focus_unconfirmed"))),
                        }
                    } else if let Some((value, range)) = expected {
                        let mut readback = type_verify_edit_result_mode(&current.element, pid, &value, range, focus_policy, current.value.as_deref(), (false, options.disable_substitutions))?;
                        if readback.verified && options.disable_substitutions {
                            readback = type_protected_key_stability(
                                &current.element, pid, &value, range, focus_policy,
                                current.value.as_deref(), &mut checkpoint,
                            )?;
                        }
                        if readback.verified {
                            progress.confirmed_utf16_units += run.source_units;
                            current.value = Some(value);
                            current.range = Some(range);
                            // Non-grid text has exact value/range proof on the same focused
                            // element; only its immediate identity/safety recheck remains.
                            needs_focus_recheck = matches!(route, TextDeliveryRoute::KeysFields) && !last;
                        } else {
                            let mut result = finish(&progress, false, Some(if options.disable_substitutions && readback.changed { "substitutions_applied" } else { "text_readback_unconfirmed" }));
                            if options.disable_substitutions && readback.changed { result.difference = readback.difference; }
                            return Ok(result);
                        }
                    } else {
                        return Ok(finish(&progress, false, Some("text_readback_unconfirmed")));
                    }
                }
                PreparedTypeKeyStep::Control { key, event } => {
                    // Only field-route interior Return needs grid provenance; the line route
                    // verifies a newline on the same text area instead of moving to a grid cell.
                    // The initial grid proof does not authorize Return after a prior Tab.
                    if matches!(route, TextDeliveryRoute::KeysFields)
                        && matches!(key, TypeControlKey::Return) && !last {
                        let same_grid = match (origin_grid_table.as_ref(), current.grid_table.as_ref()) {
                            (Some(origin), Some(now)) => (unsafe {
                                CFEqual(origin.as_CFTypeRef(), now.as_CFTypeRef())
                            }) != 0,
                            // Bare AXCell provenance authorizes Return only while the exact
                            // original cell still has focus; a run can move focus before Tab.
                            (None, None) => origin_is_ax_cell && !focus_changed_from_origin
                                && (unsafe {
                                    CFEqual(current.element.as_CFTypeRef(), origin_element.as_CFTypeRef())
                                }) != 0,
                            _ => false,
                        };
                        if !current.grid_cell || !same_grid {
                            return Ok(finish(&progress, false, Some("focus_unconfirmed")));
                        }
                    }
                    let source_units = event.source_units;
                    type_key_post_event(event, pid, typing_effective_delivery(options.delivery), &mut checkpoint)?;
                    progress.posted_utf16_units += source_units;
                    progress.control_keys_posted += 1;
                    match route {
                        TextDeliveryRoute::KeysLines => {
                            let Some((value, range)) = type_key_expected(current.value.as_deref(), current.range, "\n") else {
                                return Ok(finish(&progress, false, Some("control_effect_unconfirmed")));
                            };
                            let mut readback = type_verify_edit_result_mode(&current.element, pid, &value, range, focus_policy, current.value.as_deref(), (false, options.disable_substitutions))?;
                            if readback.verified && options.disable_substitutions {
                                readback = type_protected_key_stability(
                                    &current.element, pid, &value, range, focus_policy,
                                    current.value.as_deref(), &mut checkpoint,
                                )?;
                            }
                            if !readback.verified {
                                let mut result = finish(&progress, false, Some(if options.disable_substitutions && readback.changed { "substitutions_applied" } else { "control_effect_unconfirmed" }));
                                if options.disable_substitutions && readback.changed { result.difference = readback.difference; }
                                return Ok(result);
                            }
                            progress.confirmed_utf16_units += source_units;
                            current.value = Some(value);
                            current.range = Some(range);
                        }
                        TextDeliveryRoute::KeysFields => {
                            if last && matches!(key, TypeControlKey::Return) && !current.grid_cell {
                                return Ok(finish(&progress, false, Some("control_effect_unconfirmed")));
                            }
                            match type_focus_read(pid, &window, TypeFocusReadRequest::Settle {
                                baseline: Some(&current.element), run_proof: None,
                            },
                                focus_policy, Duration::from_secs(1), &mut checkpoint)? {
                                TypeFocusRead::Settled(next) => {
                                    progress.focus_transitions += 1;
                                    focus_changed_from_origin = true;
                                    if current.value.is_some() && current.range.is_some()
                                        && next.value.is_some() && next.range.is_some() {
                                        progress.confirmed_utf16_units += source_units;
                                    }
                                    current = next;
                                    needs_focus_recheck = true;
                                }
                                TypeFocusRead::NotMoved => return Ok(finish(&progress, false, Some("focus_not_moved"))),
                                TypeFocusRead::Secure => return Ok(finish(&progress, false, Some("secure_field"))),
                                TypeFocusRead::Unconfirmed => return Ok(finish(&progress, false, Some("focus_unconfirmed"))),
                            }
                        }
                        _ => return Ok(finish(&progress, false, Some("control_effect_unconfirmed"))),
                    }
                }
            }
        }
        let verified = progress.confirmed_utf16_units == progress.total_utf16_units;
        Ok(finish(&progress, verified, (!verified).then_some("text_readback_unconfirmed")))
    }
