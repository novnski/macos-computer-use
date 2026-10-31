pub fn capture(
    options: &CaptureOptions,
    control: &RequestControl,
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
    if let Some(reason) = capture_exclusion_reason(&app) {
        return Err(EngineError::CaptureExcluded(reason));
    }
    // Refuse known unresolved evidence before any target/privacy reads. A fresh probe runs
    // immediately before SCK after those bounded reads complete.
    capture_require_confirmation_status(capture_consent_snapshot())?;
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
    let window = capture_window(&root, app.pid, options.window_id, control)?;
    capture_checkpoint(control)?;
    let frame = capture_window_frame(&window, control)?;
    let (window_id, bounds) = match options.window_id {
        Some(id) => (id, capture_window_bounds(app.pid, id)?),
        None => {
            let candidates = capture_candidates(app.pid)?;
            let mut matches = candidates
                .iter()
                .copied()
                .filter(|(_, bounds)| capture_frame_matches(frame, *bounds))
                .collect::<Vec<_>>();
            // Headless AX/Quartz origins may differ. Unique dimensions within this exact
            // owner's entire window list still identify the only eligible window.
            if matches.is_empty() {
                matches = candidates
                    .into_iter()
                    .filter(|(_, bounds)| capture_dimensions_match(frame, *bounds))
                    .collect();
            }
            if matches.len() != 1 {
                return Err(EngineError::WindowNotFound);
            }
            matches[0]
        }
    };
    // An approximate nearest window is insufficient authority to capture pixels.
    if !capture_dimensions_match(frame, bounds) {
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
    let captured = sck_window_rgba(app.pid, window_id, bounds, control);
    capture_record_consent_outcome(&captured);
    let mut raw = captured?;
    capture_checkpoint(control)?;
    let redacted_regions = capture_secure_regions(&window, control)?;
    if before != redacted_regions || capture_window_frame(&window, control)? != frame {
        return Err(EngineError::CapturePrivacyIncomplete(
            "window or secure fields changed during capture".into(),
        ));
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
    // AX providers may keep reporting the old frame during a real WindowServer resize.
    // Revalidate the independent owner-bound CG row at the final pixel release boundary.
    let current_bounds = capture_window_bounds(app.pid, window_id)?;
    if (current_bounds.origin.x, current_bounds.origin.y, current_bounds.size.width, current_bounds.size.height)
        != (bounds.origin.x, bounds.origin.y, bounds.size.width, bounds.size.height) {
        return Err(EngineError::CapturePrivacyIncomplete(
            "window geometry changed before image return".into(),
        ));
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
    })
}

fn core_graphics_window(
    pid: i32,
    expected: ElementFrame,
) -> Result<(CGWindowID, CGRect), EngineError> {
    core_graphics_window_with_options(
        pid,
        expected,
        kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements,
    )
}

fn core_graphics_window_any_space(
    pid: i32,
    expected: ElementFrame,
) -> Result<(CGWindowID, CGRect), EngineError> {
    core_graphics_window_with_options(pid, expected, kCGWindowListExcludeDesktopElements)
}

fn observed_windows(pid: i32, elements: &[ObservedElement],roots:&[AXUIElement]) -> Vec<ObservedWindow> {
    let mut accessibility_windows = elements
        .iter()
        .filter(|element| element.role.as_deref() == Some("AXWindow"))
        .filter_map(|element| {
            element.frame.map(|frame| {
                (
                    frame,
                    element.title.as_deref().unwrap_or_default().to_string(),
                    roots.iter().find(|root|unsafe{CFHash(root.as_CFTypeRef())} as u64==element.identity_hash).and_then(topology_window_id),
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
            .position(|(frame, accessibility_title,exact_id)| {
                exact_id.is_none_or(|id|id==window_id)
                    && (frame.width - bounds.size.width).abs() < 2.0
                    && (frame.height - bounds.size.height).abs() < 2.0
                    && core_graphics_title.as_ref().is_none_or(|title| {
                        accessibility_title.is_empty() || accessibility_title == title
                    })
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

fn core_graphics_window_with_options(
    pid: i32,
    expected: ElementFrame,
    options: u32,
) -> Result<(CGWindowID, CGRect), EngineError> {
    let list = create_window_list(options, kCGNullWindowID).ok_or(EngineError::WindowNotFound)?;
    let descriptions = create_description_from_array(list).ok_or(EngineError::WindowNotFound)?;
    // SAFETY: these are immortal CoreGraphics key constants; the get-rule wrappers retain
    // them for the duration of the local CFString values.
    let owner_key = unsafe { CFString::wrap_under_get_rule(kCGWindowOwnerPID) };
    let layer_key = unsafe { CFString::wrap_under_get_rule(kCGWindowLayer) };
    let number_key = unsafe { CFString::wrap_under_get_rule(kCGWindowNumber) };
    let bounds_key = unsafe { CFString::wrap_under_get_rule(kCGWindowBounds) };
    let mut candidates = Vec::new();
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
        let score = (bounds.origin.x - expected.x).abs()
            + (bounds.origin.y - expected.y).abs()
            + (bounds.size.width - expected.width).abs()
            + (bounds.size.height - expected.height).abs();
        if score.is_finite() {
            candidates.push((score, window_id, bounds));
        }
    }
    candidates.sort_by(|left, right| left.0.total_cmp(&right.0));
    candidates
        .into_iter()
        .next()
        .map(|(_, id, bounds)| (id, bounds))
        .ok_or(EngineError::WindowNotFound)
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
