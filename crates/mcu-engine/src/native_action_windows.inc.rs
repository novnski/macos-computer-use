    // Window roots for target validation, and the observed window that owns a focused element.
    /// The observed AX window that owns a focused element. An element inside an attached sheet
    /// (its own Quartz window, not an AX window) can name the sheet, or no window at all for a
    /// remote panel view, so it belongs to the AX window the sheet is attached to. That window is
    /// accepted only through an `AXSheet` ancestor; anything else keeps the direct lookup.
    fn focused_owner_window(
        state: &StoredObservation,
        element: &AXUIElement,
    ) -> Result<AXUIElement, EngineError> {
        let direct = element.window().or_else(|_| element.top_level_ui_element());
        if let Ok(window) = &direct
            && pointer_observed_window(state, window).is_ok()
        {
            return Ok(window.clone());
        }
        let mut in_sheet = false;
        let mut candidate = element.parent().ok();
        for _ in 0..64 {
            let Some(node) = candidate else { break };
            let _ = node.set_messaging_timeout(0.2);
            match node.role().ok().map(|role| role.to_string()).as_deref() {
                Some("AXSheet") => in_sheet = true,
                Some("AXWindow") if in_sheet => return Ok(node),
                Some("AXWindow") | Some("AXApplication") | None => break,
                _ => {}
            }
            candidate = node.parent().ok();
        }
        direct.map_err(|_| EngineError::PointerWindowUnavailable)
    }

    fn observation_roots(root: &AXUIElement) -> Vec<AXUIElement> {
        let mut windows = root
            .windows()
            .ok()
            .map(|windows| {
                windows
                    .iter()
                    .map(|window| window.clone())
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        if !windows.is_empty() {
            // Same order as observe, so a slow window cannot hide an observed target behind it.
            main_windows_first(&mut windows, |focused| {
                if focused {
                    root.focused_window().ok()
                } else {
                    root.main_window().ok()
                }
            });
            return windows;
        }
        vec![
            root.focused_window()
                .or_else(|_| root.main_window())
                .unwrap_or_else(|_| root.clone()),
        ]
    }
