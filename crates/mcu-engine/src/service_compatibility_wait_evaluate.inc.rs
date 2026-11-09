fn wait_condition_refused(index: usize, message: impl std::fmt::Display) -> EngineError {
    EngineError::Structured {
        code: "invalid_condition".into(),
        message: format!("invalid_condition: conditions[{index}]{message}; nothing was sent"),
        details: serde_json::json!({"outcome":"refused","replay":false}),
    }
}

fn wait_text(value: &str) -> String {
    value.chars().take(200).collect()
}

/// The element as wait results show it (role, title and the fields a match can use).
fn wait_element_json(row: &ObservedElement) -> serde_json::Value {
    let mut value = serde_json::json!({
        "role": row.role.as_deref().unwrap_or(""),
        "title": wait_text(row.title.as_deref().or(row.text.as_deref()).unwrap_or("")),
    });
    for (key, field) in [
        ("subrole", &row.subrole),
        ("identifier", &row.identifier),
        ("description", &row.description),
    ] {
        if let Some(text) = field.as_deref().filter(|text| !text.is_empty()) {
            value[key] = serde_json::json!(wait_text(text));
        }
    }
    if row.secure {
        value["value"] = serde_json::json!("[REDACTED]");
    } else if let Some(text) = &row.value {
        value["value"] = serde_json::json!(wait_text(text));
    }
    if let Some(enabled) = row.enabled {
        value["enabled"] = serde_json::json!(enabled);
    }
    if let Some(focused) = row.focused {
        value["focused"] = serde_json::json!(focused);
    }
    value
}

fn wait_surface_type(row: &ObservedElement) -> Option<&'static str> {
    let dialog = matches!(row.subrole.as_deref(), Some("AXDialog" | "AXSystemDialog"));
    match row.role.as_deref() {
        Some("AXSheet") => Some("sheet"),
        Some("AXWindow") if dialog => Some("dialog"),
        Some("AXWindow") => Some("window"),
        _ => None,
    }
}

fn wait_surface_json(row: &ObservedElement) -> serde_json::Value {
    serde_json::json!({
        "type": wait_surface_type(row).unwrap_or("window"),
        "title": wait_text(row.title.as_deref().unwrap_or("")),
        "role": row.role.as_deref().unwrap_or(""),
        "subrole": row.subrole.as_deref().unwrap_or(""),
    })
}

fn wait_value_hash(row: &ObservedElement) -> Option<u64> {
    row.value_fingerprint
        .or_else(|| row.value.as_ref().map(wait_hash))
}

fn wait_millis(duration: Duration) -> u64 {
    duration.as_millis().min(u128::from(u64::MAX)) as u64
}

fn wait_bundle_pids(bundle: &str) -> Result<HashSet<i32>, EngineError> {
    Ok(native::applications()?
        .running
        .iter()
        .filter(|candidate| candidate.bundle_id.as_deref() == Some(bundle))
        .map(|candidate| candidate.pid)
        .collect())
}

impl LocalEngine {
    /// Evaluates one condition and records what it saw in `state.detail`. Returns whether it holds
    /// now (latching conditions keep holding once seen). Without a usable Accessibility read the
    /// previous status stands rather than claiming an absence.
    #[allow(clippy::too_many_arguments)]
    fn evaluate_compatibility_wait(
        &self,
        index: usize,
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
                    return Ok(state.latched || state.holds);
                };
                let rows = observation
                    .elements
                    .iter()
                    .filter(|row| compatibility_match(selector, row))
                    .collect::<Vec<_>>();
                let mut detail = serde_json::json!({
                    "traversalComplete": true,
                    "nodes": observation.elements.len(),
                    "matches": rows.len(),
                });
                let (holds, subject) = if condition == "valueChanged" {
                    if !state.baseline {
                        if let Some(from) = from_value {
                            state.baseline_value = Some(from.clone());
                            state.baseline_hash = Some(wait_hash(from));
                        } else if let Some(row) = rows
                            .iter()
                            .find(|row| !row.secure && wait_value_hash(row).is_some())
                        {
                            state.baseline_value = row.value.clone();
                            state.baseline_hash = wait_value_hash(row);
                        } else {
                            return Err(wait_condition_refused(
                                index,
                                " valueChanged found no matching element with a readable value at the start; pass fromValue or wait for it to appear first",
                            ));
                        }
                        for row in &rows {
                            if !row.secure {
                                state.values.insert(row.id.clone(), state.baseline_hash);
                            }
                        }
                        state.baseline = true;
                    }
                    let subject = rows.first().copied();
                    state.latched |= subject.is_some_and(|row| {
                        !row.secure
                            && wait_value_hash(row).is_some()
                            && wait_value_hash(row) != state.baseline_hash
                    });
                    detail["baselineValue"] = state
                        .baseline_value
                        .as_deref()
                        .map_or(serde_json::Value::Null, |value| {
                            serde_json::json!(wait_text(value))
                        });
                    (state.latched, subject)
                } else {
                    state.baseline = true;
                    match condition.as_str() {
                        "appears" => (!rows.is_empty(), rows.first().copied()),
                        "disappears" => (rows.is_empty(), None),
                        "enabled" => {
                            let subject = rows
                                .iter()
                                .find(|row| row.enabled == Some(true))
                                .or(rows.first())
                                .copied();
                            (subject.is_some_and(|row| row.enabled == Some(true)), subject)
                        }
                        "focused" => {
                            let subject = rows
                                .iter()
                                .find(|row| row.focused == Some(true))
                                .or(rows.first())
                                .copied();
                            (subject.is_some_and(|row| row.focused == Some(true)), subject)
                        }
                        _ => (false, None),
                    }
                };
                if let Some(row) = subject {
                    detail["element"] = wait_element_json(row);
                }
                state.detail = detail;
                holds
            }
            C::Window {
                event,
                window_type,
                title,
                exact,
            } => {
                let Some(observation) = observation else {
                    return Ok(state.latched);
                };
                let kind = window_type.as_deref().unwrap_or("any");
                let surfaces = observation
                    .elements
                    .iter()
                    .filter(|row| wait_surface_type(row).is_some())
                    .collect::<Vec<_>>();
                let matching = surfaces
                    .iter()
                    .filter(|row| {
                        (kind == "any" || wait_surface_type(row) == Some(kind))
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
                    .copied()
                    .collect::<Vec<_>>();
                let ids = matching
                    .iter()
                    .map(|row| row.id.clone())
                    .collect::<HashSet<_>>();
                let mut detail = serde_json::json!({
                    "surfaces": surfaces.iter().map(|row| wait_surface_json(row)).collect::<Vec<_>>(),
                });
                if state.since_start {
                    detail["since"] = serde_json::json!("start_app");
                }
                if !state.baseline {
                    if event == "closed" && ids.is_empty() {
                        return Err(wait_condition_refused(
                            index,
                            format_args!(
                                " closed: no matching {} is open at the start",
                                if kind == "any" { "window or sheet" } else { kind }
                            ),
                        ));
                    }
                    state.ids = ids;
                    state.baseline = true;
                } else if event == "created" {
                    if let Some(created) = matching.iter().find(|row| !state.ids.contains(&row.id)) {
                        state.latched = true;
                        state.surface = Some(wait_surface_json(created));
                    }
                } else {
                    let gone = state.ids.difference(&ids).count();
                    detail["closed"] = serde_json::json!(gone);
                    state.latched |= gone > 0;
                }
                if let Some(surface) = &state.surface {
                    detail["surface"] = surface.clone();
                }
                state.detail = detail;
                state.latched
            }
            C::FocusChanged { selector } => {
                let Some(observation) = observation else {
                    return Ok(state.latched);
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
                state.detail = serde_json::json!({
                    "element": focus.map_or(serde_json::Value::Null, wait_element_json),
                });
                state.latched
            }
            C::App {
                event,
                bundle_id,
                threshold_ms,
            } => match event.as_str() {
                "notResponding" => {
                    state.baseline = true;
                    state.latched |= ax_timed_out;
                    state.detail = serde_json::json!({
                        "thresholdMs": threshold_ms.unwrap_or(2000),
                        "readTimedOut": ax_timed_out,
                    });
                    state.latched
                }
                "launched" => {
                    let bundle = bundle_id.as_deref().unwrap_or("");
                    let running = wait_bundle_pids(bundle)?;
                    events["applicationReads"] =
                        serde_json::json!(events["applicationReads"].as_u64().unwrap_or(0) + 1);
                    // Only a process that was not running at the start counts as launched.
                    let baseline = state.baseline_pids.get_or_insert_with(|| running.clone());
                    state.baseline = true;
                    if state.launched_pid.is_none() {
                        state.launched_pid = running
                            .iter()
                            .filter(|pid| !baseline.contains(pid))
                            .min()
                            .copied();
                    }
                    let mut pids = baseline.iter().copied().collect::<Vec<_>>();
                    pids.sort_unstable();
                    let mut detail = serde_json::json!({"baselinePids": pids});
                    if let Some(pid) = state.launched_pid {
                        detail["pid"] = serde_json::json!(pid);
                        state.latched = true;
                    }
                    state.detail = detail;
                    state.latched
                }
                _ => {
                    let running = native::applications()?.running;
                    events["applicationReads"] =
                        serde_json::json!(events["applicationReads"].as_u64().unwrap_or(0) + 1);
                    let present = running
                        .iter()
                        .filter(|candidate| {
                            if let Some(bundle_id) = bundle_id {
                                candidate.bundle_id.as_ref() == Some(bundle_id)
                            } else {
                                app.is_some_and(|app| {
                                    app.pid == candidate.pid && app.bundle_id == candidate.bundle_id
                                })
                            }
                        })
                        .map(|candidate| candidate.pid)
                        .collect::<Vec<_>>();
                    state.baseline = true;
                    state.detail = serde_json::json!({"running": present});
                    state.latched |= present.is_empty();
                    state.latched
                }
            },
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
                state.frames += 1;
                if state.signature != Some(signature) {
                    if state.signature.is_some() {
                        state.change_frames += 1;
                    }
                    state.signature = Some(signature);
                    state.changed = Some(now);
                }
                state.baseline = true;
                let quiet = Duration::from_millis(quiet_ms.unwrap_or(500));
                let quiet_for = state.changed.map_or(Duration::ZERO, |changed| changed.elapsed());
                state.detail = serde_json::json!({
                    "windowId": capture.window_id,
                    "frames": state.frames,
                    "captures": state.frames,
                    "changeFrames": state.change_frames,
                    "quietForMs": wait_millis(quiet_for),
                    "quietMs": wait_millis(quiet),
                });
                quiet_for >= quiet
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
                    #[cfg(unix)]
                    let inode = std::os::unix::fs::MetadataExt::ino(&metadata);
                    #[cfg(not(unix))]
                    let inode = 0u64;
                    let signature = wait_hash((
                        metadata.len(),
                        metadata.modified().ok(),
                        metadata.is_file(),
                        inode,
                    ));
                    if state.signature != Some(signature) {
                        state.signature = Some(signature);
                        state.changed = Some(now);
                    }
                    let mut detail = serde_json::json!({"exists": true, "size": metadata.len()});
                    if condition == "exists" {
                        state.detail = detail;
                        true
                    } else {
                        // A first sighting counts as a change: stability is observed by this wait.
                        let stable = Duration::from_millis(stable_ms.unwrap_or(1000));
                        let quiet = state.changed.map_or(Duration::ZERO, |changed| changed.elapsed());
                        detail["stableForMs"] = serde_json::json!(wait_millis(quiet));
                        detail["stableMs"] = serde_json::json!(wait_millis(stable));
                        state.detail = detail;
                        quiet >= stable
                    }
                } else {
                    state.signature = None;
                    state.changed = None;
                    let mut detail = serde_json::json!({"exists": false});
                    if condition == "stable" {
                        detail["note"] = serde_json::json!("file does not exist");
                    }
                    state.detail = detail;
                    false
                }
            }
        };
        Ok(matched)
    }
}
