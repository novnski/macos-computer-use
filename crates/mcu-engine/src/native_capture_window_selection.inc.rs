    // Which Accessibility element's secure-field scan authorizes a Quartz window's pixels: the
    // focused/main window, an explicit AX window, or an attached sheet (its own Quartz window).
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
        let bounds = capture_window_bounds(pid, id)
            .map_err(|error| capture_window_error(error, "ax_selection_quartz_bounds", pid, Some(id)))?;
        let mut windows = match budget.read_result(root, || root.windows()) {
            Some(Ok(rows)) => rows.iter().map(|window| window.clone()).collect::<Vec<_>>(),
            Some(Err(error)) => {
                return Err(capture_scan_incomplete("window inventory unreadable", Some(&error), 0, 0));
            }
            None => {
                return Err(capture_scan_incomplete("window inventory deadline", None, 0, 0));
            }
        };
        let fallback_inventory = windows.is_empty();
        if fallback_inventory {
            // Observation also uses focused/main when AXWindows is empty. Capture admits a
            // fallback only with an exact native window number, never just matching bounds.
            for window in [
                budget.read(root, || root.focused_window()),
                budget.read(root, || root.main_window()),
            ].into_iter().flatten() {
                if !context_owner(&window, pid) { continue; }
                let window = capture_sheet_owner(window, pid, &mut budget, control)?;
                let native_id = budget.read(&window, || {
                    Ok::<_, accessibility::Error>(topology_window_id(&window))
                }).flatten();
                if native_id.is_some() && !windows.iter().any(|existing| unsafe {
                    CFEqual(existing.as_CFTypeRef(), window.as_CFTypeRef()) != 0
                }) { windows.push(window); }
            }
        }
        if windows.len() > 6_000 {
            return Err(EngineError::CapturePrivacyIncomplete("window count exceeds scan bound".into()));
        }
        let mut window_frames = Vec::new();
        let mut exact_frames = Vec::new();
        let mut unidentified_frames = Vec::new();
        for window in &windows {
            capture_checkpoint(control)?;
            if !context_owner(window, pid) { return Err(EngineError::WindowNotFound); }
            let native_id = budget.read(window, || {
                Ok::<_, accessibility::Error>(topology_window_id(window))
            }).flatten();
            let value = frame_budgeted(window, &mut budget)
                .ok_or_else(|| EngineError::CapturePrivacyIncomplete("window geometry unreadable".into()))?;
            window_frames.push((window.clone(), value));
            if native_id == Some(id) { exact_frames.push((window.clone(), value)); }
            else if native_id.is_none() && !fallback_inventory {
                // Preserve the existing legacy-inventory mapping for providers with no number.
                unidentified_frames.push((window.clone(), value));
            }
        }
        if budget.exhausted() || budget.timed_out() > 0 {
            return Err(EngineError::CapturePrivacyIncomplete("window selection deadline".into()));
        }
        if exact_frames.len() > 1 { return Err(EngineError::WindowNotFound); }
        if let Some((window, frame)) = exact_frames.first() {
            // The native window number plus the verified CG owner identifies this exact
            // privacy root. Same-frame siblings cannot make a different window borrow it.
            // Keep dimensional agreement and every later geometry/privacy release gate.
            if !capture_dimensions_match(*frame, bounds) {
                return Err(EngineError::CapturePrivacyIncomplete("exact AX/Quartz window dimensions differ".into()));
            }
            capture_checkpoint(control)?;
            return Ok((window.clone(), None));
        }
        // Providers without a native ID retain the pre-existing unique-geometry contract.
        // A known contradictory native ID is never included in this fallback.
        if let Some(window) = capture_window_by_frame(&unidentified_frames, bounds, pid, id)? {
            capture_checkpoint(control)?;
            return Ok((window, None));
        }
        let exact_count = exact_frames.len();
        let unidentified_count = unidentified_frames.len();
        // Not an AX window: an attached sheet is its own Quartz window. Its own subtree is then
        // the secure-field scan root, so the scan covers exactly the pixels captured.
        let elements = window_frames.into_iter().map(|(window, _)| window).collect::<Vec<_>>();
        let checkpoint = || capture_checkpoint(control);
        let sheet = capture_sheet_window(&elements, pid, id, &mut budget, &checkpoint)?;
        capture_checkpoint(control)?;
        sheet.map(|(sheet, _, _)| (sheet, None)).ok_or_else(|| EngineError::Structured {
            code: "window_not_found".into(),
            message: "No exact AX window or sheet matched the requested capture window".into(),
            details: serde_json::json!({"captureStage":"ax_window_selection","selectionStage":"no_exact_window_or_sheet","pid":pid,"windowId":id,"axWindowCount":windows.len(),"exactIdCount":exact_count,"unidentifiedWindowCount":unidentified_count,"fallbackInventory":fallback_inventory,"outcome":"refused","replay":false}),
        })
    }

    fn capture_window_by_frame(window_frames: &[(AXUIElement, ElementFrame)], bounds: CGRect, pid: i32, id: u32)
        -> Result<Option<AXUIElement>, EngineError> {
        let mut matches = window_frames.iter()
            .filter(|(_, frame)| capture_frame_matches(*frame, bounds)).collect::<Vec<_>>();
        if matches.is_empty() {
            matches = window_frames.iter().filter(|(_, frame)| capture_dimensions_match(*frame, bounds)).collect();
        }
        if matches.len() != 1 { return Ok(None); }
        // One AX window can match several owned Quartz windows, for example an inaccessible
        // sibling stacked at the same frame. An explicit ID must not authorize pairing that
        // sibling's pixels with this window's secure-field scan. Require the reverse mapping
        // to be unique as well, just as the focused-window path already does.
        if !capture_reverse_unique(matches[0].1, pid, id)? { return Ok(None); }
        Ok(Some(matches[0].0.clone()))
    }

    fn capture_reverse_unique(frame: ElementFrame, pid: i32, id: u32) -> Result<bool, EngineError> {
        let candidates = capture_candidates(pid)?;
        let mut reverse = candidates.iter().filter(|(_, bounds)| capture_frame_matches(frame, *bounds)).collect::<Vec<_>>();
        if reverse.is_empty() {
            reverse = candidates.iter().filter(|(_, bounds)| capture_dimensions_match(frame, *bounds)).collect();
        }
        Ok(reverse.len() == 1 && reverse[0].0 == id)
    }

    /// A sheet is its own WindowServer window but not one of the app's AX windows. Resolve window
    /// `id` to the one `AXSheet` attached to an AX window (or to such a sheet; two levels) whose
    /// frame matches the window's bounds, with the reverse Quartz mapping unique and naming `id`.
    /// Returns the sheet, the index of its top-level AX window and the window's bounds. `None`
    /// means no unique sheet; an unreadable or bounded-out walk refuses instead of guessing.
    fn capture_sheet_window(
        windows: &[AXUIElement],
        pid: i32,
        id: u32,
        budget: &mut NativeAxReadBudget,
        checkpoint: &dyn Fn() -> Result<(), EngineError>,
    ) -> Result<Option<(AXUIElement, usize, CGRect)>, EngineError> {
        let bounds = match capture_window_bounds(pid, id) {
            Ok(bounds) => bounds,
            Err(EngineError::WindowNotFound) => return Ok(None),
            Err(error) => return Err(error),
        };
        let incomplete = || EngineError::CapturePrivacyIncomplete("sheet selection unreadable".into());
        let mut sheets = Vec::new();
        let mut frontier = windows.iter().enumerate()
            .map(|(owner, window)| (window.clone(), owner, 0u8)).collect::<Vec<_>>();
        while let Some((parent, owner, depth)) = frontier.pop() {
            checkpoint()?;
            if depth >= 2 { continue; }
            let Some(children) = budget.read(&parent, || parent.children()) else { continue; };
            if children.len() > 2_000 {
                return Err(EngineError::CapturePrivacyIncomplete("sheet selection exceeds scan bound".into()));
            }
            for child in children.iter() {
                checkpoint()?;
                if !budget.read(&child, || child.role()).is_some_and(|role| role == "AXSheet") { continue; }
                let frame = frame_budgeted(&child, budget).ok_or_else(incomplete)?;
                sheets.push((child.clone(), owner, frame));
                frontier.push((child.clone(), owner, depth + 1));
            }
            if sheets.len() > 64 {
                return Err(EngineError::CapturePrivacyIncomplete("sheet count exceeds scan bound".into()));
            }
        }
        if budget.exhausted() || budget.timed_out() > 0 {
            return Err(EngineError::CapturePrivacyIncomplete("sheet selection deadline".into()));
        }
        let mut matches = sheets.iter().filter(|(_, _, frame)| capture_frame_matches(*frame, bounds)).collect::<Vec<_>>();
        if matches.is_empty() {
            matches = sheets.iter().filter(|(_, _, frame)| capture_dimensions_match(*frame, bounds)).collect();
        }
        if matches.len() != 1 || !capture_reverse_unique(matches[0].2, pid, id)? {
            return Ok(None);
        }
        let (sheet, owner, _) = matches[0];
        Ok(Some((sheet.clone(), *owner, bounds)))
    }
