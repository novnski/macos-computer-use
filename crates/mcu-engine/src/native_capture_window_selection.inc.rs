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
        if let Some(window) = capture_window_by_frame(&window_frames, bounds, pid, id)? {
            capture_checkpoint(control)?;
            return Ok((window, None));
        }
        // Not an AX window: an attached sheet is its own Quartz window. Its own subtree is then
        // the secure-field scan root, so the scan covers exactly the pixels captured.
        let elements = window_frames.into_iter().map(|(window, _)| window).collect::<Vec<_>>();
        let checkpoint = || capture_checkpoint(control);
        let sheet = capture_sheet_window(&elements, pid, id, &mut budget, &checkpoint)?;
        capture_checkpoint(control)?;
        sheet.map(|(sheet, _, _)| (sheet, None)).ok_or(EngineError::WindowNotFound)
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
