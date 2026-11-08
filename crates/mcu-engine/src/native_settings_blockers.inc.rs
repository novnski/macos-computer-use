fn settings_sheet_blockers(
    owner: &RunningApplication,
    screen_windows: &[&ScreenWindow],
    target: Option<&RunningApplication>,
    target_windows: &[&ScreenWindow],
    budget: &mut NativeAxReadBudget,
) -> (Vec<Blocker>, usize) {
    let root = AXUIElement::application(owner.pid);
    let roots = budget
        .read(&root, || root.windows())
        .map(|windows| {
            windows
                .iter()
                .map(|element| element.clone())
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    let mut candidates = Vec::new();
    for window in roots {
        if budget.exhausted() {
            break;
        }
        let role = budget
            .read(&window, || window.role())
            .map(|value| value.to_string())
            .unwrap_or_default();
        if role == "AXSheet" {
            candidates.push((window, None));
            continue;
        }
        let children = budget
            .read(&window, || window.children())
            .map(|children| {
                children
                    .iter()
                    .map(|element| element.clone())
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        for child in children {
            let child_role = budget
                .read(&child, || child.role())
                .map(|value| value.to_string())
                .unwrap_or_default();
            if child_role == "AXSheet" {
                candidates.push((child, Some(window.clone())));
            }
        }
    }
    let mut seen = HashSet::new();
    let mut blockers = Vec::new();
    let mut file_panels_skipped = 0;
    for (sheet, parent) in candidates {
        if budget.exhausted() {
            break;
        }
        // SAFETY: the retained sheet is a Core Foundation object alive for this scan.
        if !seen.insert(unsafe { CFHash(sheet.as_CFTypeRef()) }) {
            continue;
        }
        if file_panel_identifier(&sheet, budget)
            || parent
                .as_ref()
                .is_some_and(|element| file_panel_identifier(element, budget))
        {
            file_panels_skipped += 1;
            continue;
        }
        if let Some(blocker) = settings_sheet_blocker(
            &sheet,
            parent.as_ref(),
            owner,
            screen_windows,
            target,
            target_windows,
            budget,
        ) {
            blockers.push(blocker);
        }
    }
    (blockers, file_panels_skipped)
}

fn file_panel_identifier(element: &AXUIElement, budget: &mut NativeAxReadBudget) -> bool {
    budget
        .read(element, || element.identifier())
        .map(|value| value.to_string())
        .is_some_and(|value| matches!(value.as_str(), "open-panel" | "save-panel"))
}

fn settings_sheet_blocker(
    sheet: &AXUIElement,
    parent: Option<&AXUIElement>,
    owner: &RunningApplication,
    screen_windows: &[&ScreenWindow],
    target: Option<&RunningApplication>,
    target_windows: &[&ScreenWindow],
    budget: &mut NativeAxReadBudget,
) -> Option<Blocker> {
    let role = budget
        .read(sheet, || sheet.role())
        .map(|value| value.to_string())?;
    let subrole = budget
        .read(sheet, || sheet.subrole())
        .map(|value| value.to_string());
    let mut title = budget
        .read(sheet, || sheet.title())
        .map(|value| value.to_string())
        .unwrap_or_default();
    let bounds = frame_budgeted(sheet, budget);
    let parent_bounds = parent.and_then(|element| frame_budgeted(element, budget));
    let matched = bounds
        .and_then(|frame| match_screen_window(owner.pid, frame, &title, screen_windows))
        .or_else(|| {
            parent_bounds
                .and_then(|frame| match_screen_window(owner.pid, frame, "", screen_windows))
        });
    let parent_window_id = parent_bounds
        .and_then(|frame| match_screen_window(owner.pid, frame, "", screen_windows))
        .map(|window| window.id);
    let summary = foreign_summary(sheet, budget);
    let style = if title.is_empty() && !summary.texts.is_empty() && !summary.buttons.is_empty() {
        "alert"
    } else {
        "custom"
    };
    if title.is_empty() && style == "alert" {
        title.clone_from(&summary.texts[0]);
    }
    let message = summary.message(&title);
    let (blocks_target, reason) = matched.map_or_else(
        || (false, "on_screen".to_string()),
        |window| blocker_relation(window, target, target_windows),
    );
    Some(Blocker {
        kind: "system_permission".to_string(),
        scope: "system".to_string(),
        owner_bundle_id: owner.bundle_id.clone().unwrap_or_default(),
        owner_pid: owner.pid,
        owner_name: owner.name.clone(),
        window_id: matched.map(|window| window.id),
        parent_window_id,
        title: title.chars().take(200).collect(),
        message,
        buttons: summary.buttons,
        button_element_ids: Vec::new(),
        blocks_target,
        agent_may_dismiss: false,
        protected: true,
        reason,
        style: Some(style.to_string()),
        bounds,
        has_secure_field: summary.secure,
        role: Some(role),
        subrole,
        layer: matched.map(|window| window.layer),
        readable: true,
        text_truncated: summary.truncated,
        file_panel: false,
        close_button: false,
        close_button_element_id: None,
        default_button: None,
        cancel_button: None,
        remote_service: None,
        automation_prompt: None,
    })
}

fn match_screen_window<'a>(
    pid: i32,
    bounds: ElementFrame,
    title: &str,
    windows: &[&'a ScreenWindow],
) -> Option<&'a ScreenWindow> {
    windows.iter().copied().find(|window| {
        window.pid == pid
            && (bounds.width - window.bounds.width).abs() < 2.0
            && (bounds.height - window.bounds.height).abs() < 2.0
            && (title.is_empty() || window.title.is_empty() || title == window.title)
    })
}
