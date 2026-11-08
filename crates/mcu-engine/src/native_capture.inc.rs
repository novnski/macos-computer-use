pub fn capture(
    options: &CaptureOptions,
    control: &RequestControl,
) -> Result<ScreenCapture, EngineError> {
    capture_with_implicit_guard(options, control, None)
}

pub(super) fn capture_implicit_observe(
    options: &CaptureOptions,
    control: &RequestControl,
    started: u64,
) -> Result<ScreenCapture, EngineError> {
    capture_with_implicit_guard(options, control, Some(started))
}

fn capture_with_implicit_guard(
    options: &CaptureOptions,
    control: &RequestControl,
    implicit_started: Option<u64>,
) -> Result<ScreenCapture, EngineError> {
    control.check_before_dispatch()?;
    let current_permissions = permissions();
    if !current_permissions.accessibility {
        return Err(EngineError::AccessibilityNotAllowed);
    }
    if !current_permissions.screen_recording {
        return Err(EngineError::ScreenRecordingNotAllowed);
    }
    let started = Instant::now();
    let app = resolve_target(&options.target)?;
    let case35_diagnostic = case35_capture_diagnostic_enabled(app.bundle_id.as_deref(), control);
    if let Some(launched) = implicit_started {
        implicit_observe_require_visible(app.pid, launched, control)?;
    }
    if let Some(reason) = capture_exclusion_reason(&app) {
        return Err(EngineError::CaptureExcluded(reason));
    }
    // A new explicit request may refresh cached unresolved evidence before AX privacy reads.
    // Visible or unreadable evidence still refuses; only a complete absence may clear it.
    let mut confirmation = capture_consent_snapshot();
    if confirmation.unresolved || confirmation.prompt == CapturePromptState::Visible {
        confirmation = capture_consent_status(current_permissions.accessibility);
    }
    capture_require_confirmation_status(confirmation)?;
    capture_checkpoint(control)?;
    let root = AXUIElement::application(app.pid);
    root.set_messaging_timeout(
        control
            .remaining()
            .unwrap_or(Duration::from_millis(250))
            .min(Duration::from_millis(250))
            .as_secs_f32()
            .max(0.001),
    )
    .map_err(|error| EngineError::AccessibilityRead(error.to_string()))?;
    let (window, window_choice) = match capture_window_choosing(&root, app.pid, options.window_id, control) {
        Ok(chosen) => chosen,
        Err(error) => {
            if case35_diagnostic && matches!(&error, EngineError::WindowNotFound) {
                case35_capture_diagnostic_store(serde_json::json!({
                    "stage":if options.window_id.is_some() {"explicit_window_selection_unavailable"} else {"ax_selection_unavailable"},
                    "ownerPid":app.pid, "requestedWindowId":options.window_id, "selectedAX":null,
                }));
            }
            return Err(error);
        }
    };
    capture_checkpoint(control)?;
    let frame = capture_window_frame(&window, control)?;
    let selection = Case35CaptureSelection {
        enabled:case35_diagnostic, pid:app.pid, requested:options.window_id,
        window:&window, frame, control,
    };
    let (window_id, bounds) = match options.window_id {
        Some(id) => match capture_window_bounds(app.pid, id) {
            Ok(bounds) => (id, bounds),
            Err(error) => {
                if case35_diagnostic && matches!(&error, EngineError::WindowNotFound) {
                    selection.record(serde_json::json!({"stage":"explicit_cg_id_missing", "selectedCGWindowId":id}));
                }
                return Err(error);
            }
        },
        None => {
            let candidates = match capture_candidates(app.pid) {
                Ok(candidates) => candidates,
                Err(error) => {
                    if case35_diagnostic && matches!(&error, EngineError::WindowNotFound) {
                        selection.record(serde_json::json!({"stage":"cg_inventory_unavailable"}));
                    }
                    return Err(error);
                }
            };
            let mut matches = candidates
                .iter()
                .copied()
                .filter(|(_, bounds)| capture_frame_matches(frame, *bounds))
                .collect::<Vec<_>>();
            let exact_count = matches.len();
            // Headless AX/Quartz origins may differ. Unique dimensions within this exact
            // owner's entire window list still identify the only eligible window.
            if matches.is_empty() {
                matches = candidates
                    .iter()
                    .copied()
                    .filter(|(_, bounds)| capture_dimensions_match(frame, *bounds))
                    .collect();
            }
            if matches.len() != 1 {
                if case35_diagnostic {
                    let dimension_count = candidates.iter()
                        .filter(|(_, bounds)| capture_dimensions_match(frame, *bounds)).count();
                    selection.record(serde_json::json!({
                        "stage":"cg_ax_frame_ambiguous", "exactMatches":exact_count,
                        "dimensionMatches":dimension_count,
                        "cgOwnerWindows":case35_cg_candidates_diagnostic(&candidates),
                    }));
                }
                return Err(EngineError::WindowNotFound);
            }
            matches[0]
        }
    };
    // An approximate nearest window is insufficient authority to capture pixels.
    if !capture_dimensions_match(frame, bounds) {
        if case35_diagnostic {
            selection.record(serde_json::json!({
                "stage":"cg_selected_dimensions_mismatch", "selectedCGWindowId":window_id,
                "selectedCG":case35_cg_candidates_diagnostic(&[(window_id, bounds)]),
            }));
        }
        return Err(EngineError::WindowNotFound);
    }
    let before = capture_secure_regions(&window, control)?;
    if let Some(reason) = capture_exclusion_reason(&app) {
        return Err(EngineError::CaptureExcluded(reason));
    }
    // Target selection/privacy IPC can outlive the first passive check. Observe again
    // before native capture rather than dispatching while a prompt is known unresolved.
    capture_require_confirmation_before_dispatch()?;
    capture_checkpoint(control)?;
    let captured = sck_window_rgba_with_implicit_guard(
        app.pid, target_key(&app), window_id, bounds, control, implicit_started,
    );
    capture_record_consent_outcome(&captured);
    let mut raw = match captured {
        Ok(raw) => raw,
        Err(error) => {
            if case35_diagnostic && matches!(&error, EngineError::WindowNotFound) {
                let mut detail = case35_capture_diagnostic_take().unwrap_or_else(|| serde_json::json!({
                    "stage":"sck_window_not_found_unclassified", "selectedCGWindowId":window_id,
                }));
                detail["selectedCG"] = case35_cg_candidates_diagnostic(&[(window_id, bounds)]);
                selection.record(detail);
            }
            return Err(error);
        }
    };
    capture_checkpoint(control)?;
    let redacted_regions = capture_secure_regions(&window, control)?;
    let frame_changed = capture_window_frame(&window, control)? != frame;
    if before != redacted_regions || frame_changed {
        return Err(EngineError::CapturePrivacyIncomplete(format!(
            "window or secure fields changed during capture; regions_before={}; regions_after={}; frame_changed={frame_changed}",
            before.len(),
            redacted_regions.len(),
        )));
    }
    redact_capture_rgba(
        &mut raw.rgba,
        raw.width,
        raw.height,
        frame,
        &redacted_regions,
    )?;
    let png = encode_rgba(raw.width, raw.height, &raw.rgba)?;
    capture_checkpoint(control)?;
    // A user's privacy choice made while SCK or either AX scan was pending must win
    // before these pixels leave the engine. This lookup synchronizes the preferences.
    if let Some(reason) = capture_exclusion_reason(&app) {
        return Err(EngineError::CaptureExcluded(reason));
    }
    capture_checkpoint(control)?;
    capture_require_confirmation_answer()?;
    capture_checkpoint(control)?;
    if let Some(launched) = implicit_started {
        implicit_observe_require_visible(app.pid, launched, control)?;
    }
    // AX providers may keep reporting the old frame during a real WindowServer resize.
    // Revalidate the independent owner-bound CG row at the final pixel release boundary.
    let current_bounds = match capture_window_bounds(app.pid, window_id) {
        Ok(value) => value,
        Err(error) => {
            if case35_diagnostic && matches!(&error, EngineError::WindowNotFound) {
                selection.record(serde_json::json!({
                    "stage":"cg_post_capture_missing", "selectedCGWindowId":window_id,
                    "selectedCG":case35_cg_candidates_diagnostic(&[(window_id, bounds)]),
                }));
            }
            return Err(error);
        }
    };
    if (current_bounds.origin.x, current_bounds.origin.y, current_bounds.size.width, current_bounds.size.height)
        != (bounds.origin.x, bounds.origin.y, bounds.size.width, bounds.size.height) {
        return Err(EngineError::CapturePrivacyIncomplete(format!(
            "window geometry changed before image return; {}",
            capture_bounds_delta(
                current_bounds.origin.x,
                current_bounds.origin.y,
                current_bounds.size.width,
                current_bounds.size.height,
                bounds,
            ),
        )));
    }
    capture_checkpoint(control)?;
    Ok(ScreenCapture {
        app,
        window_id,
        frame,
        pixel_width: raw.width,
        pixel_height: raw.height,
        pixels_per_point: raw.pixels_per_point,
        redactions: redacted_regions.len(),
        redacted_regions,
        capture_engine: "screen_capture_kit".to_string(),
        displays: capture_displays(bounds),
        // Capture success alone does not prove the user accepted macOS's delayed prompt.
        confirmation: "capture_succeeded_system_confirmation_unverified".to_string(),
        png,
        elapsed_ms: started.elapsed().as_secs_f64() * 1_000.0,
        source_time:Some(raw.source_time),
        window_choice,
    })
}

fn observed_windows(pid: i32, elements: &[ObservedElement],window_ids:&HashMap<u64,u32>) -> Vec<ObservedWindow> {
    let mut accessibility_windows = elements
        .iter()
        .filter(|element| element.role.as_deref() == Some("AXWindow"))
        .filter_map(|element| {
            element.frame.map(|frame| {
                (
                    frame,
                    element.title.as_deref().unwrap_or_default().to_string(),
                    window_ids.get(&element.identity_hash).copied(),
                )
            })
        })
        .collect::<Vec<_>>();
    if accessibility_windows.is_empty() {
        return Vec::new();
    }
    let Some(list) = create_window_list(kCGWindowListExcludeDesktopElements, kCGNullWindowID)
    else {
        return Vec::new();
    };
    let Some(descriptions) = create_description_from_array(list) else {
        return Vec::new();
    };
    // SAFETY: these are immortal CoreGraphics key constants. The get-rule wrappers retain
    // them while this bounded, passive window-list read is in progress.
    let owner_key = unsafe { CFString::wrap_under_get_rule(kCGWindowOwnerPID) };
    let layer_key = unsafe { CFString::wrap_under_get_rule(kCGWindowLayer) };
    let number_key = unsafe { CFString::wrap_under_get_rule(kCGWindowNumber) };
    let bounds_key = unsafe { CFString::wrap_under_get_rule(kCGWindowBounds) };
    let title_key = unsafe { CFString::wrap_under_get_rule(kCGWindowName) };
    let on_screen_key = unsafe { CFString::wrap_under_get_rule(kCGWindowIsOnscreen) };
    let mut windows = Vec::new();
    for description in descriptions.iter() {
        if dictionary_number(&description, &owner_key) != Some(i64::from(pid))
            || dictionary_number(&description, &layer_key) != Some(0)
        {
            continue;
        }
        let Some(window_id) = dictionary_number(&description, &number_key)
            .and_then(|value| u32::try_from(value).ok())
        else {
            continue;
        };
        let Some(bounds) = description
            .find(&bounds_key)
            .and_then(|value| value.downcast::<CFDictionary>())
            .and_then(|value| CGRect::from_dict_representation(&value))
        else {
            continue;
        };
        let core_graphics_title =
            dictionary_string(&description, &title_key).filter(|value| !value.is_empty());
        // AX and CoreGraphics can expose different vertical origins in a headless display.
        // Ownership is already exact by pid; dimensions, title when readable and one-to-one
        // removal bind the CG row to a window the app actually exposes through Accessibility.
        let Some(index) = accessibility_windows
            .iter()
            .position(|(frame, accessibility_title,exact_id)| match exact_id {
                // The window server's own number identifies this window. CoreGraphics bounds can
                // include a one-point compositor border (macOS 27), so sizes need not agree.
                Some(id) => *id == window_id,
                None => {
                    (frame.width - bounds.size.width).abs() <= 2.0
                        && (frame.height - bounds.size.height).abs() <= 2.0
                        && core_graphics_title.as_ref().is_none_or(|title| {
                            accessibility_title.is_empty() || accessibility_title == title
                        })
                }
            })
        else {
            continue;
        };
        let (_, accessibility_title,exact_id) = accessibility_windows.remove(index);
        let title = core_graphics_title.unwrap_or(accessibility_title);
        windows.push(ObservedWindow {
            window_id,
            title,
            bounds: WindowBounds {
                x: bounds.origin.x,
                y: bounds.origin.y,
                width: bounds.size.width,
                height: bounds.size.height,
            },
            on_screen: dictionary_bool(&description, &on_screen_key).unwrap_or(false),
            match_strategy: if exact_id.is_some(){"window_id"}else{"frame"}.to_string(),
        });
    }
    windows
}

/// Windows the row limit never reached: a large window can use the whole budget, and the rest are
/// still this app's windows. Their exact IDs were read from the roots before the walk, so no further
/// Accessibility reads are needed, and they follow the walked windows.
fn append_unreached_windows(pid: i32, windows: &mut Vec<ObservedWindow>, window_ids: &HashMap<u64, u32>) {
    let mut unreached = window_ids.values().copied()
        .filter(|id| !windows.iter().any(|window| window.window_id == *id))
        .collect::<Vec<_>>();
    if unreached.is_empty() {
        return;
    }
    unreached.sort_unstable();
    let Some(list) = create_window_list(kCGWindowListExcludeDesktopElements, kCGNullWindowID) else { return; };
    let Some(descriptions) = create_description_from_array(list) else { return; };
    // SAFETY: these are immortal CoreGraphics key constants, as in observed_windows.
    let owner_key = unsafe { CFString::wrap_under_get_rule(kCGWindowOwnerPID) };
    let layer_key = unsafe { CFString::wrap_under_get_rule(kCGWindowLayer) };
    let number_key = unsafe { CFString::wrap_under_get_rule(kCGWindowNumber) };
    let bounds_key = unsafe { CFString::wrap_under_get_rule(kCGWindowBounds) };
    let title_key = unsafe { CFString::wrap_under_get_rule(kCGWindowName) };
    let on_screen_key = unsafe { CFString::wrap_under_get_rule(kCGWindowIsOnscreen) };
    for description in descriptions.iter() {
        if dictionary_number(&description, &owner_key) != Some(i64::from(pid))
            || dictionary_number(&description, &layer_key) != Some(0)
        {
            continue;
        }
        let Some(window_id) = dictionary_number(&description, &number_key)
            .and_then(|value| u32::try_from(value).ok())
            .filter(|id| unreached.binary_search(id).is_ok())
        else {
            continue;
        };
        let Some(bounds) = description
            .find(&bounds_key)
            .and_then(|value| value.downcast::<CFDictionary>())
            .and_then(|value| CGRect::from_dict_representation(&value))
        else {
            continue;
        };
        windows.push(ObservedWindow {
            window_id,
            title: dictionary_string(&description, &title_key).unwrap_or_default(),
            bounds: WindowBounds {
                x: bounds.origin.x,
                y: bounds.origin.y,
                width: bounds.size.width,
                height: bounds.size.height,
            },
            on_screen: dictionary_bool(&description, &on_screen_key).unwrap_or(false),
            match_strategy: "window_id".to_string(),
        });
    }
}

fn dictionary_number(dictionary: &CFDictionary<CFString, CFType>, key: &CFString) -> Option<i64> {
    dictionary.find(key)?.downcast::<CFNumber>()?.to_i64()
}

fn dictionary_string(
    dictionary: &CFDictionary<CFString, CFType>,
    key: &CFString,
) -> Option<String> {
    dictionary
        .find(key)?
        .downcast::<CFString>()
        .map(|value| value.to_string())
}

fn dictionary_bool(dictionary: &CFDictionary<CFString, CFType>, key: &CFString) -> Option<bool> {
    dictionary
        .find(key)?
        .downcast::<CFBoolean>()
        .map(bool::from)
}

fn encode_rgba(width: u32, height: u32, rgba: &[u8]) -> Result<Vec<u8>, EngineError> {
    let mut encoded = Vec::new();
    {
        let mut encoder = png::Encoder::new(&mut encoded, width, height);
        encoder.set_color(png::ColorType::Rgba);
        encoder.set_depth(png::BitDepth::Eight);
        let mut writer = encoder
            .write_header()
            .map_err(|error| EngineError::Capture(error.to_string()))?;
        writer
            .write_image_data(rgba)
            .map_err(|error| EngineError::Capture(error.to_string()))?;
    }
    Ok(encoded)
}
