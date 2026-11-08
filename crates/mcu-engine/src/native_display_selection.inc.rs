    #[derive(Clone, Debug, PartialEq)]
    struct DisplayWindowRow {
        id: u32,
        pid: i32,
        frame: ElementFrame,
    }

    fn display_capture_error(reason: &str) -> EngineError {
        EngineError::CapturePrivacyIncomplete(reason.into())
    }

    fn display_capture_geometry(id: u32) -> Result<super::CaptureDisplay, EngineError> {
        let active = CGDisplay::active_displays()
            .map_err(|_| EngineError::Capture("active display list unavailable".into()))?;
        if id == 0 || active.len() > 32 || !active.contains(&id) {
            return Err(super::perception::error("display_not_found", "select one active display ID from macos_layout; nothing was sent"));
        }
        let bounds = CGDisplay::new(id).bounds();
        capture_displays(bounds).into_iter().find(|display| display.display_id == id)
            .filter(|display| {
                let frame = display.frame;
                [frame.x, frame.y, frame.width, frame.height, display.scale_x, display.scale_y, display.rotation_degrees]
                    .iter().all(|value| value.is_finite())
                    && frame.width > 0.0 && frame.height > 0.0
                    && display.scale_x > 0.0 && display.scale_y > 0.0
                    && display.pixel_width > 0 && display.pixel_height > 0
                    && display.pixel_width <= 16_384 && display.pixel_height <= 16_384
                    && display.pixel_width.saturating_mul(display.pixel_height) <= 32_000_000
            }).ok_or_else(|| EngineError::Capture("display exceeds capture pixel limit".into()))
    }

    fn display_capture_rows(frame: ElementFrame, control: &RequestControl) -> Result<Vec<DisplayWindowRow>, EngineError> {
        capture_checkpoint(control)?;
        let rows = copy_window_info(kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements, kCGNullWindowID)
            .ok_or_else(|| display_capture_error("visible window list unavailable"))?;
        let rows: CFArray<CFDictionary<CFString, CFType>> = unsafe { CFArray::wrap_under_get_rule(rows.as_concrete_TypeRef()) };
        if rows.len() > 4_096 { return Err(display_capture_error("visible window list exceeds bound")); }
        let owner = unsafe { CFString::wrap_under_get_rule(kCGWindowOwnerPID) };
        let number = unsafe { CFString::wrap_under_get_rule(kCGWindowNumber) };
        let layer = unsafe { CFString::wrap_under_get_rule(kCGWindowLayer) };
        let bounds = unsafe { CFString::wrap_under_get_rule(kCGWindowBounds) };
        let alpha = unsafe { CFString::wrap_under_get_rule(kCGWindowAlpha) };
        let mut output = Vec::new();
        for row in rows.iter() {
            capture_checkpoint(control)?;
            // Desktop elements are excluded above. Layer zero omits app menu-bar extras,
            // menus, sheets in other layers, Dock, notifications and system overlays.
            if dictionary_number(&row, &layer) != Some(0) { continue; }
            if row.find(&alpha).and_then(|value| value.downcast::<CFNumber>())
                .and_then(|value| value.to_f64()).is_some_and(|value| value <= 0.0) { continue; }
            let pid = dictionary_number(&row, &owner).and_then(|value| i32::try_from(value).ok())
                .filter(|pid| *pid > 0).ok_or_else(|| display_capture_error("visible window owner unreadable"))?;
            let id = dictionary_number(&row, &number).and_then(|value| u32::try_from(value).ok())
                .filter(|id| *id > 0).ok_or_else(|| display_capture_error("visible window ID unreadable"))?;
            let rect = row.find(&bounds).and_then(|value| value.downcast::<CFDictionary>())
                .and_then(|value| CGRect::from_dict_representation(&value))
                .ok_or_else(|| display_capture_error("visible window geometry unreadable"))?;
            let candidate = ElementFrame { x: rect.origin.x, y: rect.origin.y,
                width: rect.size.width, height: rect.size.height };
            if ![candidate.x, candidate.y, candidate.width, candidate.height].iter().all(|value| value.is_finite()) {
                return Err(display_capture_error("visible window geometry invalid"));
            }
            if display_frames_intersect(frame, candidate) { output.push(DisplayWindowRow { id, pid, frame: candidate }); }
        }
        Ok(output)
    }

    fn display_frames_intersect(left: ElementFrame, right: ElementFrame) -> bool {
        right.width > 0.0 && right.height > 0.0
            && left.x < right.x + right.width && right.x < left.x + left.width
            && left.y < right.y + right.height && right.y < left.y + left.height
    }

    fn display_requested_pids(options: &super::DisplayCaptureOptions, control: &RequestControl) -> Result<Option<HashSet<i32>>, EngineError> {
        let Some(apps) = &options.apps else { return Ok(None); };
        if apps.is_empty() || apps.len() > 50 || apps.iter().any(|app| app.is_empty() || app.len() > 1_024) {
            return Err(EngineError::InvalidInput("apps must contain 1 to 50 nonempty app names, bundle IDs or PIDs".into()));
        }
        let mut pids = HashSet::new();
        for app in apps {
            capture_checkpoint(control)?;
            // `apps` only narrows: a name or bundle ID shared by several processes names each
            // of them, and every owner still passes the same eligibility checks before drawing.
            match app.parse::<i32>() {
                Ok(pid) if pid > 0 => match resolve_target_candidate(&AppTarget::Pid { pid }) {
                    Ok(app) => { pids.insert(app.pid); }
                    Err(EngineError::ApplicationNotFound) => {},
                    Err(error) => return Err(error),
                },
                _ => pids.extend(query_candidates(app).into_iter().map(|app| app.pid)),
            }
        }
        Ok(Some(pids))
    }

    fn display_app_eligible(app: &RunningApplication) -> bool {
        matches!(app.activation_policy, ActivationPolicy::Regular)
            && ensure_target_allowed(app).is_ok()
            && capture_exclusion_reason(app).is_none()
            && !app.bundle_id.as_deref().is_some_and(|bundle| matches!(bundle,
                "com.apple.dock" | "com.apple.systemuiserver" | "com.apple.controlcenter"
                | "com.apple.notificationcenterui" | "com.apple.WindowManager"))
    }

    fn display_same_app(left: &RunningApplication, right: &RunningApplication) -> bool {
        left.pid == right.pid && left.bundle_id == right.bundle_id && left.name == right.name
    }
