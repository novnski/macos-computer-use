impl LocalEngine {
    #[allow(clippy::too_many_arguments)]
    fn evaluate_compatibility_wait(
        &self,
        condition: &CompatibilityWaitCondition,
        state: &mut CompatibilityWaitState,
        observation: Option<&Observation>,
        app: Option<&RunningApplication>,
        ax_timed_out: bool,
        control: &RequestControl,
        events: &mut serde_json::Value,
    ) -> Result<bool, EngineError> {
        use CompatibilityWaitCondition as C;
        control.check_before_dispatch()?;
        let now = Instant::now();
        let matched = match condition {
            C::Element {
                state: condition,
                selector,
                from_value,
            } => {
                let Some(observation) = observation else {
                    return Ok(false);
                };
                let rows = observation
                    .elements
                    .iter()
                    .filter(|row| compatibility_match(selector, row))
                    .collect::<Vec<_>>();
                if condition == "valueChanged" {
                    if !state.baseline {
                        for row in &rows {
                            if !row.secure {
                                state.values.insert(
                                    row.id.clone(),
                                    from_value
                                        .as_ref()
                                        .map(wait_hash)
                                        .or(row.value_fingerprint)
                                        .or_else(|| row.value.as_ref().map(wait_hash)),
                                );
                            }
                        }
                        state.baseline = true;
                    }
                    state.latched |= observation.elements.iter().any(|row| {
                        !row.secure
                            && state.values.get(&row.id).is_some_and(|prior| {
                                *prior
                                    != row
                                        .value_fingerprint
                                        .or_else(|| row.value.as_ref().map(wait_hash))
                            })
                    });
                    state.latched
                } else {
                    state.baseline = true;
                    match condition.as_str() {
                        "appears" => !rows.is_empty(),
                        "disappears" => rows.is_empty(),
                        "enabled" => rows.iter().any(|row| row.enabled == Some(true)),
                        "focused" => rows.iter().any(|row| row.focused == Some(true)),
                        _ => false,
                    }
                }
            }
            C::Window {
                event,
                window_type,
                title,
                exact,
            } => {
                let Some(observation) = observation else {
                    return Ok(false);
                };
                let kind = window_type.as_deref().unwrap_or("any");
                let ids = observation
                    .elements
                    .iter()
                    .filter(|row| {
                        let role = row.role.as_deref();
                        let subrole = row.subrole.as_deref();
                        let is_dialog = matches!(subrole, Some("AXDialog" | "AXSystemDialog"));
                        let type_matches = match kind {
                            "sheet" => role == Some("AXSheet"),
                            "dialog" => role == Some("AXWindow") && is_dialog,
                            "window" => role == Some("AXWindow") && !is_dialog,
                            _ => matches!(role, Some("AXWindow" | "AXSheet")),
                        };
                        type_matches
                            && title.as_ref().is_none_or(|title| {
                                row.title.as_ref().is_some_and(|actual| {
                                    if *exact {
                                        actual == title
                                    } else {
                                        actual.contains(title)
                                    }
                                })
                            })
                    })
                    .map(|row| row.id.clone())
                    .collect::<HashSet<_>>();
                if !state.baseline {
                    state.ids = ids.clone();
                    state.baseline = true;
                } else {
                    state.latched |= if event == "created" {
                        ids.difference(&state.ids).next().is_some()
                    } else {
                        state.ids.difference(&ids).next().is_some()
                    };
                }
                state.latched
            }
            C::FocusChanged { selector } => {
                let Some(observation) = observation else {
                    return Ok(false);
                };
                let focus = observation
                    .elements
                    .iter()
                    .find(|row| row.focused == Some(true));
                let id = focus.map(|row| row.id.clone());
                if !state.baseline {
                    state.focus = id.clone();
                    state.baseline = true;
                } else {
                    state.latched |= id != state.focus
                        && focus.is_some_and(|row| {
                            selector
                                .as_ref()
                                .is_none_or(|selector| compatibility_match(selector, row))
                        });
                }
                state.latched
            }
            C::App {
                event, bundle_id, ..
            } => {
                if event == "notResponding" {
                    state.baseline = true;
                    state.latched |= ax_timed_out;
                    state.latched
                } else {
                    let running = native::applications()?.running;
                    events["applicationReads"] =
                        serde_json::json!(events["applicationReads"].as_u64().unwrap_or(0) + 1);
                    let present = running.iter().any(|candidate| {
                        if let Some(bundle_id) = bundle_id {
                            candidate.bundle_id.as_ref() == Some(bundle_id)
                        } else {
                            app.is_some_and(|app| {
                                app.pid == candidate.pid && app.bundle_id == candidate.bundle_id
                            })
                        }
                    });
                    state.baseline = true;
                    // Application launch/termination conditions are level checks, and stay latched
                    // after the desired state has been observed, as Workspace-backed waits do.
                    state.latched |= if event == "launched" {
                        present
                    } else {
                        !present
                    };
                    state.latched
                }
            }
            C::VisualSettle {
                quiet_ms,
                window_id,
            } => {
                let app = app.ok_or(EngineError::ApplicationNotFound)?;
                let capture = self.guarded_capture(
                    CaptureOptions {
                        target: AppTarget::Pid { pid: app.pid },
                        window_id: *window_id,
                    },
                    control,
                )?;
                events["captures"] =
                    serde_json::json!(events["captures"].as_u64().unwrap_or(0) + 1);
                let signature = wait_hash((
                    &capture.png,
                    capture.window_id,
                    capture.pixel_width,
                    capture.pixel_height,
                    capture.frame.x.to_bits(),
                    capture.frame.y.to_bits(),
                    capture.redactions,
                ));
                if state.signature != Some(signature) {
                    state.signature = Some(signature);
                    state.changed = Some(now);
                }
                state.baseline = true;
                state.changed.is_some_and(|changed| {
                    changed.elapsed() >= Duration::from_millis(quiet_ms.unwrap_or(500))
                })
            }
            C::File {
                path,
                state: condition,
                stable_ms,
            } => {
                events["fileChecks"] =
                    serde_json::json!(events["fileChecks"].as_u64().unwrap_or(0) + 1);
                let metadata = match std::fs::metadata(path) {
                    Ok(value) => Some(value),
                    Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
                    Err(_) => {
                        return Err(EngineError::InvalidInput(
                            "wait_file_metadata_unavailable".into(),
                        ));
                    }
                };
                state.baseline = true;
                if let Some(metadata) = metadata {
                    let signature =
                        wait_hash((metadata.len(), metadata.modified().ok(), metadata.is_file()));
                    if state.signature != Some(signature) {
                        state.signature = Some(signature);
                        state.changed = Some(now);
                    }
                    condition == "exists"
                        || state.changed.is_some_and(|changed| {
                            changed.elapsed() >= Duration::from_millis(stable_ms.unwrap_or(1000))
                        })
                } else {
                    state.signature = None;
                    state.changed = None;
                    false
                }
            }
        };
        Ok(matched)
    }
}
