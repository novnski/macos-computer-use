    include!("native_implicit_observe_window.inc.rs");

    fn capture_checkpoint(control: &RequestControl) -> Result<(), EngineError> {
        control.check_after_dispatch().map_err(|error| match error {
            EngineError::CancelledBeforeDispatch | EngineError::CancelledAfterDispatch => EngineError::CaptureCancelled,
            EngineError::TimeoutBeforeDispatch | EngineError::TimeoutAfterDispatch => EngineError::CaptureTimeout,
            other => other,
        })
    }

    fn capture_exclusion_reason(app: &RunningApplication) -> Option<String> {
        let key = target_key(app)?;
        let domain = CFString::new(&settings_domain());
        let preference = CFString::new("ConsentApps");
        // Refresh this process's preference cache so a user's newly saved privacy choice wins.
        unsafe { core_foundation_sys::preferences::CFPreferencesAppSynchronize(domain.as_concrete_TypeRef()); }
        // SAFETY: CFPreferences returns a retained property-list object, or null.
        let raw = unsafe { CFPreferencesCopyAppValue(preference.as_concrete_TypeRef(), domain.as_concrete_TypeRef()) };
        if !raw.is_null() {
            let value = unsafe { CFType::wrap_under_create_rule(raw.cast()) };
            if let Some(dict) = value.downcast::<CFDictionary>() {
                let dict = unsafe { CFDictionary::<CFString, CFType>::wrap_under_get_rule(dict.as_concrete_TypeRef()) };
                if let Some(row) = dict.find(CFString::new(&key)).and_then(|value| value.downcast::<CFDictionary>()) {
                    let row = unsafe { CFDictionary::<CFString, CFType>::wrap_under_get_rule(row.as_concrete_TypeRef()) };
                    if let Some(choice) = row.find(CFString::new("neverCapture")).and_then(|value| value.downcast::<CFBoolean>()) {
                        return bool::from(choice).then(|| "user_list".into());
                    }
                }
            }
        }
        match app.bundle_id.as_deref() {
            Some("com.apple.keychainaccess") => Some("keychain".into()),
            Some(bundle) if PASSWORD_MANAGERS.contains(&bundle) => Some("password_manager".into()),
            _ => None,
        }
    }

    fn capture_window_bounds(pid: i32, id: u32) -> Result<CGRect, EngineError> {
        capture_candidates(pid)?.into_iter().find_map(|(candidate, bounds)| (candidate == id).then_some(bounds))
            .ok_or(EngineError::WindowNotFound)
    }

    fn capture_frame_matches(frame: ElementFrame, bounds: CGRect) -> bool {
        // CoreGraphics may include a one-point compositor border on both sides of a translucent
        // window. The PID-bound reverse mapping below still requires one unique AX/CG pairing.
        (frame.x - bounds.origin.x).abs() <= 2.0 && (frame.y - bounds.origin.y).abs() <= 2.0
            && capture_dimensions_match(frame, bounds)
    }

    fn capture_dimensions_match(frame: ElementFrame, bounds: CGRect) -> bool {
        (frame.width - bounds.size.width).abs() <= 2.0 && (frame.height - bounds.size.height).abs() <= 2.0
    }

    fn capture_candidates(pid: i32) -> Result<Vec<(u32, CGRect)>, EngineError> {
        let rows = copy_window_info(kCGWindowListExcludeDesktopElements, kCGNullWindowID)
            .ok_or(EngineError::WindowNotFound)?;
        let rows: CFArray<CFDictionary<CFString, CFType>> = unsafe { CFArray::wrap_under_get_rule(rows.as_concrete_TypeRef()) };
        let owner = unsafe { CFString::wrap_under_get_rule(kCGWindowOwnerPID) };
        let number = unsafe { CFString::wrap_under_get_rule(kCGWindowNumber) };
        let layer = unsafe { CFString::wrap_under_get_rule(kCGWindowLayer) };
        let bounds = unsafe { CFString::wrap_under_get_rule(kCGWindowBounds) };
        Ok(rows.iter().filter_map(|row| {
            if dictionary_number(&row, &owner) != Some(i64::from(pid))
                || dictionary_number(&row, &layer) != Some(0) { return None; }
            let id = u32::try_from(dictionary_number(&row, &number)?).ok()?;
            let rect = row.find(&bounds)?.downcast::<CFDictionary>().and_then(|value| CGRect::from_dict_representation(&value))?;
            Some((id, rect))
        }).collect())
    }

    fn capture_ax_budget(control: &RequestControl) -> NativeAxReadBudget {
        let deadline = control.deadline.map_or(Instant::now() + Duration::from_secs(2), |deadline| {
            deadline.min(Instant::now() + Duration::from_secs(2))
        });
        let mut budget = NativeAxReadBudget::successor(deadline);
        budget.per_read = Duration::from_millis(200);
        budget
    }

    fn capture_window_frame(window: &AXUIElement, control: &RequestControl) -> Result<ElementFrame, EngineError> {
        capture_checkpoint(control)?;
        let mut budget = capture_ax_budget(control);
        let value = frame_budgeted(window, &mut budget)
            .ok_or_else(|| EngineError::CapturePrivacyIncomplete("window geometry unreadable".into()))?;
        capture_checkpoint(control)?;
        if budget.exhausted() {
            return Err(EngineError::CapturePrivacyIncomplete("window geometry deadline".into()));
        }
        Ok(value)
    }

    // AXFocusedWindow returns an attached sheet, which has its own Quartz window but is not one of
    // the app's AX windows, so it can pass neither revalidation nor pairing. Capture the window
    // that owns it; that window's secure-field scan already walks the sheet as its child.
    fn capture_sheet_owner(window: AXUIElement, pid: i32, budget: &mut NativeAxReadBudget, control: &RequestControl) -> Result<AXUIElement, EngineError> {
        let role = budget.read(&window, || window.role());
        capture_checkpoint(control)?;
        if budget.exhausted() || budget.timed_out() > 0 {
            return Err(EngineError::CapturePrivacyIncomplete("window selection deadline".into()));
        }
        if !role.as_ref().is_some_and(|role| *role == "AXSheet") {
            return Ok(window);
        }
        let owner = budget.read(&window, || window.parent())
            .filter(|owner| context_owner(owner, pid))
            .ok_or(EngineError::WindowNotFound)?;
        let owner_role = budget.read(&owner, || owner.role());
        capture_checkpoint(control)?;
        if budget.exhausted() || budget.timed_out() > 0 {
            return Err(EngineError::CapturePrivacyIncomplete("window selection deadline".into()));
        }
        if !owner_role.as_ref().is_some_and(|role| *role == "AXWindow") {
            return Err(EngineError::WindowNotFound);
        }
        Ok(owner)
    }

    fn capture_window(root: &AXUIElement, pid: i32, id: Option<u32>, control: &RequestControl) -> Result<AXUIElement, EngineError> {
        capture_window_choosing(root, pid, id, control).map(|(window, _)| window)
    }

    /// The capture window and, without `id`, which rule chose it: `focused`, `main` or
    /// `on_screen` (the only window). docs/features/tool-loop.md, "Screenshot window".
    fn capture_window_choosing(root: &AXUIElement, pid: i32, id: Option<u32>, control: &RequestControl) -> Result<(AXUIElement, Option<&'static str>), EngineError> {
        let mut budget = capture_ax_budget(control);
        let Some(id) = id else {
            let chosen = budget.read(root, || root.focused_window()).map(|window| (window, "focused"))
                .or_else(|| budget.read(root, || root.main_window()).map(|window| (window, "main")))
                .or_else(|| budget.read(root, || root.windows()).and_then(|windows| {
                    (windows.len() == 1).then(|| (windows.get(0).expect("one window").clone(), "on_screen"))
                }));
            capture_checkpoint(control)?;
            if budget.exhausted() || budget.timed_out() > 0 {
                return Err(EngineError::CapturePrivacyIncomplete("window selection deadline".into()));
            }
            let (window, choice) = chosen.ok_or(EngineError::WindowNotFound)?;
            return capture_sheet_owner(window, pid, &mut budget, control).map(|window| (window, Some(choice)));
        };
        let bounds = capture_window_bounds(pid, id)?;
        let windows = budget.read(root, || root.windows()).ok_or(EngineError::WindowNotFound)?;
        if windows.len() > 6_000 {
            return Err(EngineError::CapturePrivacyIncomplete("window count exceeds scan bound".into()));
        }
        let mut window_frames = Vec::new();
        for window in windows.iter() {
            capture_checkpoint(control)?;
            let value = frame_budgeted(&window, &mut budget)
                .ok_or_else(|| EngineError::CapturePrivacyIncomplete("window geometry unreadable".into()))?;
            window_frames.push((window.clone(), value));
        }
        if budget.exhausted() {
            return Err(EngineError::CapturePrivacyIncomplete("window selection deadline".into()));
        }
        let mut matches = window_frames.iter()
            .filter(|(_, frame)| capture_frame_matches(*frame, bounds)).collect::<Vec<_>>();
        if matches.is_empty() {
            matches = window_frames.iter().filter(|(_, frame)| capture_dimensions_match(*frame, bounds)).collect();
        }
        if matches.len() != 1 { return Err(EngineError::WindowNotFound); }
        // One AX window can match several owned Quartz windows, for example an inaccessible
        // sibling stacked at the same frame. An explicit ID must not authorize pairing that
        // sibling's pixels with this window's secure-field scan. Require the reverse mapping
        // to be unique as well, just as the focused-window path already does.
        let matched_frame = matches[0].1;
        let candidates = capture_candidates(pid)?;
        let mut reverse = candidates.iter().filter(|(_, bounds)| capture_frame_matches(matched_frame, *bounds)).collect::<Vec<_>>();
        if reverse.is_empty() {
            reverse = candidates.iter().filter(|(_, bounds)| capture_dimensions_match(matched_frame, *bounds)).collect();
        }
        if reverse.len() != 1 || reverse[0].0 != id { return Err(EngineError::WindowNotFound); }
        capture_checkpoint(control)?;
        Ok((matches[0].0.clone(), None))
    }

    // macOS 27 answers kAXErrorFailure for the subrole of some plain controls, such as Calculator's
    // buttons, which would otherwise refuse every screenshot of that window. A secure field keeps a
    // text-entry role, so a failure is ignored only for these known non-editable roles, and their
    // children are still scanned. Text-entry and unknown roles still fail closed.
    fn capture_role_cannot_be_secure(role: &str) -> bool {
        matches!(role, "AXButton" | "AXMenuButton" | "AXPopUpButton" | "AXCheckBox" | "AXRadioButton"
            | "AXDisclosureTriangle" | "AXStaticText" | "AXImage" | "AXGroup" | "AXToolbar" | "AXSplitter"
            | "AXSplitGroup" | "AXScrollArea" | "AXScrollBar" | "AXValueIndicator" | "AXSlider" | "AXTabGroup"
            | "AXList" | "AXOutline" | "AXTable" | "AXRow" | "AXColumn" | "AXCell" | "AXWindow" | "AXSheet"
            | "AXMenuBar" | "AXMenuBarItem" | "AXMenu" | "AXMenuItem" | "AXLayoutArea" | "AXLayoutItem" | "AXLink"
            | "AXHeading" | "AXProgressIndicator" | "AXBusyIndicator" | "AXLevelIndicator" | "AXRadioGroup")
    }

    // Refusal detail is limited to fixed stage names, AX error codes and counts. Roles, titles
    // and values are app content and must never appear here.
    fn capture_scan_incomplete(stage: &str, error: Option<&accessibility::Error>, depth: u8, nodes: usize) -> EngineError {
        let code = match error {
            Some(accessibility::Error::Ax(code)) => code.to_string(),
            Some(_) => "other".to_string(),
            None => "no_reply".to_string(),
        };
        EngineError::CapturePrivacyIncomplete(format!("{stage}; ax={code}; depth={depth}; nodes={nodes}"))
    }

    // Numbers only, for a geometry refusal. Window bounds are already public in every observation.
    fn capture_bounds_delta(x: f64, y: f64, width: f64, height: f64, expected: CGRect) -> String {
        format!("dx={},dy={},dw={},dh={}", x - expected.origin.x, y - expected.origin.y,
            width - expected.size.width, height - expected.size.height)
    }

    // Privacy walks never read values or descendants of secure fields. Missing optional subrole
    // is normal; errors reading role/children, unreadable secure geometry or any bound fail closed.
    fn capture_secure_regions(window: &AXUIElement, control: &RequestControl) -> Result<Vec<ElementFrame>, EngineError> {
        let mut budget = capture_ax_budget(control);
        let mut queue = std::collections::VecDeque::from([(window.clone(), 0_u8)]);
        let mut seen = HashSet::new();
        let mut regions = Vec::new();
        while let Some((element, depth)) = queue.pop_front() {
            capture_checkpoint(control)?;
            if budget.exhausted() || seen.len() >= 6_000 || depth > 40 {
                return Err(capture_scan_incomplete("scan bound reached", None, depth, seen.len()));
            }
            let identity = unsafe { CFHash(element.as_CFTypeRef()) };
            if !seen.insert(identity) { continue; }
            let role = match budget.read_result(&element, || element.role()) {
                Some(Ok(role)) => role.to_string(),
                Some(Err(error)) => return Err(capture_scan_incomplete("role unreadable", Some(&error), depth, seen.len())),
                None => return Err(capture_scan_incomplete("role unreadable", None, depth, seen.len())),
            };
            let subrole = budget.read_result(&element, || element.subrole())
                .ok_or_else(|| capture_scan_incomplete("subrole deadline", None, depth, seen.len()))?;
            let secure = match subrole {
                Ok(value) => value == kAXSecureTextFieldSubrole,
                Err(error) if is_absent_ax_attribute(&error) => false,
                Err(accessibility::Error::Ax(code)) if code == kAXErrorFailure && capture_role_cannot_be_secure(&role) => false,
                Err(error) => return Err(capture_scan_incomplete("subrole unreadable", Some(&error), depth, seen.len())),
            };
            if secure {
                let field = frame_budgeted(&element, &mut budget).filter(|frame| frame.width > 0.0 && frame.height > 0.0)
                    .ok_or_else(|| capture_scan_incomplete("secure geometry unreadable", None, depth, seen.len()))?;
                regions.push(ElementFrame { x: field.x - 2.0, y: field.y - 2.0,
                    width: field.width + 4.0, height: field.height + 4.0 });
                continue;
            }
            let children = match budget.read_result(&element, || element.children()) {
                Some(Ok(children)) => Some(children),
                Some(Err(error)) if permits_absent_children(&role) && is_absent_ax_attribute(&error) => None,
                Some(Err(error)) => return Err(capture_scan_incomplete("children unreadable", Some(&error), depth, seen.len())),
                None => return Err(capture_scan_incomplete("children unreadable", None, depth, seen.len())),
            };
            if let Some(children) = children {
                if queue.len().saturating_add(children.len() as usize) > 6_000 {
                    return Err(capture_scan_incomplete("child count exceeds scan bound", None, depth, seen.len()));
                }
                for child in children.iter() { queue.push_back((child.clone(), depth + 1)); }
            }
            if !budget.structurally_complete() {
                return Err(capture_scan_incomplete("children unreadable", None, depth, seen.len()));
            }
        }
        regions.sort_by(|a, b| a.x.total_cmp(&b.x).then_with(|| a.y.total_cmp(&b.y)));
        regions.dedup();
        capture_checkpoint(control)?;
        if budget.exhausted() { return Err(EngineError::CapturePrivacyIncomplete("scan deadline".into())); }
        Ok(regions)
    }

    fn redact_capture_rgba(rgba: &mut [u8], width: u32, height: u32, bounds: ElementFrame,
        regions: &[ElementFrame]) -> Result<(), EngineError> {
        if bounds.width <= 0.0 || bounds.height <= 0.0 {
            return Err(EngineError::CapturePrivacyIncomplete("invalid window geometry".into()));
        }
        let sx = f64::from(width) / bounds.width;
        let sy = f64::from(height) / bounds.height;
        for region in regions {
            let x0 = ((region.x - bounds.x) * sx).floor().clamp(0.0, f64::from(width)) as usize;
            let y0 = ((region.y - bounds.y) * sy).floor().clamp(0.0, f64::from(height)) as usize;
            let x1 = ((region.x + region.width - bounds.x) * sx).ceil().clamp(0.0, f64::from(width)) as usize;
            let y1 = ((region.y + region.height - bounds.y) * sy).ceil().clamp(0.0, f64::from(height)) as usize;
            for y in y0..y1 { for x in x0..x1 {
                let offset = (y * width as usize + x) * 4;
                rgba[offset..offset + 4].copy_from_slice(&[120, 120, 120, 255]);
            } }
        }
        Ok(())
    }

    fn capture_displays(bounds: CGRect) -> Vec<super::CaptureDisplay> {
        CGDisplay::active_displays().unwrap_or_default().into_iter().filter_map(|id| {
            let display = CGDisplay::new(id);
            let rect = display.bounds();
            if rect.size.width <= 0.0 || rect.size.height <= 0.0
                || rect.origin.x >= bounds.origin.x + bounds.size.width
                || rect.origin.y >= bounds.origin.y + bounds.size.height
                || rect.origin.x + rect.size.width <= bounds.origin.x
                || rect.origin.y + rect.size.height <= bounds.origin.y { return None; }
            // Mode pixel/point ratios remain valid when desktop bounds rotate. Dividing raw
            // native pixel width by a quarter-turned desktop width would invent a density.
            let (mut scale_x, mut scale_y) = display.display_mode()
                .filter(|mode| mode.width() > 0 && mode.height() > 0)
                .map(|mode| (mode.pixel_width() as f64 / mode.width() as f64,
                    mode.pixel_height() as f64 / mode.height() as f64))
                .unwrap_or((display.pixels_wide() as f64 / rect.size.width,
                    display.pixels_high() as f64 / rect.size.height));
            let rotation = display.rotation();
            if (rotation / 90.0).round() as i32 % 2 != 0 { std::mem::swap(&mut scale_x, &mut scale_y); }
            Some(super::CaptureDisplay { display_id: id,
                frame: ElementFrame { x: rect.origin.x, y: rect.origin.y, width: rect.size.width, height: rect.size.height },
                pixel_width: (rect.size.width * scale_x).round() as u64,
                pixel_height: (rect.size.height * scale_y).round() as u64,
                scale_x, scale_y, rotation_degrees: rotation })
        }).collect()
    }
