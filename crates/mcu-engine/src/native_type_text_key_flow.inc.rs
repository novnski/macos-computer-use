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
            previous_units, focus_policy, grid_cell, grid_table, route, focus_events,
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
                foreground: matches!(options.delivery, KeyDelivery::ForegroundLease),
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
                foreground: matches!(options.delivery, KeyDelivery::ForegroundLease),
            },
            &mut checkpoint,
        )?;
        type_dispatched_checkpoint(pid, &mut checkpoint)?;
        let mut progress = TypeKeyProgress::new(plan.total_source_units);
        let front_before = super::focus::frontmost_pid();
        let mut synthetic_focus = if let Some((focus_on, focus_off)) = focus_events {
            // The envelope is prepared before consumption, but never posted until the exact
            // target and window have passed the post-consume passive check. Own focus-off as
            // soon as focus-on is posted so every later error/cancellation releases it.
            focus_on.post_to_pid(pid);
            let release = SyntheticFocusRelease::new(focus_off, pid);
            std::thread::sleep(Duration::from_millis(40));
            type_dispatched_checkpoint(pid, &mut checkpoint)?;
            Some(release)
        } else {
            None
        };
        let target = if synthetic_focus.is_some() {
            // Focus-on is itself a dispatched event. It may change Chrome's control, window,
            // value or selection, so no text/selection write may use the earlier AX target.
            // A failed bounded read leaves focus-off owned by the RAII guard and returns an
            // unknown consumed outcome without posting a text key.
            type_post_consume_target(
                state,
                TypePostconsumeExpectation {
                    element_id: &focused_id,
                    before: before.as_deref(),
                    range: old_range,
                    focus_policy,
                    window: Some(&window),
                    foreground: false,
                },
                &mut checkpoint,
            )?
        } else {
            target
        };
        let result_context = TypeKeyResultContext {
            state, options, focused_id: &focused_id, route, previous_units, started, front_before,
            synthetic_focus: synthetic_focus.is_some(),
        };
        let mut finish = |progress: &TypeKeyProgress, verified: bool, error: Option<&'static str>| {
            if let Some(release) = synthetic_focus.as_mut() {
                release.release();
            }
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
                        type_key_post_event(event, pid, options.delivery, &mut checkpoint)?;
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
                        if type_verify_edit(&current.element, pid, &value, range, focus_policy)? {
                            progress.confirmed_utf16_units += run.source_units;
                            current.value = Some(value);
                            current.range = Some(range);
                            // Non-grid text has exact value/range proof on the same focused
                            // element; only its immediate identity/safety recheck remains.
                            needs_focus_recheck = matches!(route, TextDeliveryRoute::KeysFields) && !last;
                        } else {
                            return Ok(finish(&progress, false, Some("text_readback_unconfirmed")));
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
                    type_key_post_event(event, pid, options.delivery, &mut checkpoint)?;
                    progress.posted_utf16_units += source_units;
                    progress.control_keys_posted += 1;
                    match route {
                        TextDeliveryRoute::KeysLines => {
                            let Some((value, range)) = type_key_expected(current.value.as_deref(), current.range, "\n") else {
                                return Ok(finish(&progress, false, Some("control_effect_unconfirmed")));
                            };
                            if !type_verify_edit(&current.element, pid, &value, range, focus_policy)? {
                                return Ok(finish(&progress, false, Some("control_effect_unconfirmed")));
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
