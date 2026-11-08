// Context a blocker snapshot adds to its passive observation: WindowServer ids for sheets, the
// Automation prompt on protected rows and the process names of remote views.

/// A sheet is its own WindowServer window but not an AX window, so the observation's window list
/// lacks it. Add the app's on-screen window whose bounds equal a sheet's frame, so the blocker
/// carries a window id (for `macos_screenshot {windowId}`). Only geometry is compared.
fn attach_sheet_windows(observation: &mut Observation, pid: i32) {
    let near = |a: f64, b: f64| (a - b).abs() < 2.0;
    let sheets = observation
        .elements
        .iter()
        .filter(|element| element.role.as_deref() == Some("AXSheet"))
        .filter_map(|element| element.frame)
        .filter(|sheet| {
            !observation
                .windows
                .iter()
                .any(|window| near(window.bounds.width, sheet.width) && near(window.bounds.height, sheet.height))
        })
        .collect::<Vec<_>>();
    if sheets.is_empty() {
        return;
    }
    let screen = blocker_screen_windows();
    for sheet in sheets {
        if let Some(window) = screen.iter().find(|window| {
            window.pid == pid
                && near(window.bounds.x, sheet.x)
                && near(window.bounds.y, sheet.y)
                && near(window.bounds.width, sheet.width)
                && near(window.bounds.height, sheet.height)
        }) {
            observation.windows.push(ObservedWindow {
                window_id: window.id,
                title: window.title.clone(),
                bounds: WindowBounds {
                    x: window.bounds.x,
                    y: window.bounds.y,
                    width: window.bounds.width,
                    height: window.bounds.height,
                },
                on_screen: true,
                match_strategy: "sheet".into(),
            });
        }
    }
}

/// A protected row that shows the Scripts helper's Automation prompt for this app says so. The
/// prompt's static text is matched transiently (structured_pending_prompt); no controls are read.
fn attach_automation_prompt(observation: &mut Observation, app: &RunningApplication) {
    if !observation.native_blockers.iter().any(|blocker| blocker.protected) {
        return;
    }
    let Some(prompt) = structured_pending_prompt(app) else {
        return;
    };
    let owner = prompt["owner"]["pid"].as_i64();
    for blocker in observation
        .native_blockers
        .iter_mut()
        .filter(|blocker| blocker.protected && owner == Some(i64::from(blocker.owner_pid)))
    {
        blocker.automation_prompt = Some(prompt.clone());
    }
}

/// Remote views name the process that draws them, once per process.
fn name_remote_owners(elements: &mut [ObservedElement]) {
    let mut names = HashMap::<i32, Option<String>>::new();
    for owner in elements.iter_mut().filter_map(|element| element.remote_owner.as_mut()) {
        owner.bundle_id = names
            .entry(owner.pid)
            .or_insert_with(|| {
                NSRunningApplication::runningApplicationWithProcessIdentifier(owner.pid)
                    .and_then(|native| native.bundleIdentifier())
                    .map(|bundle| bundle.to_string())
            })
            .clone();
    }
}

/// A blocker's decision buttons are reported even when the bounded read stopped before them, for
/// example an open panel whose file browser filled the read before its Cancel
/// (docs/features/blockers.md). Its default and cancel buttons and its titled buttons outside
/// content views join the observation as children of the blocker, with their own IDs. Bounded:
/// four blockers, 150 reads each, depth 6, 500 ms in all.
fn add_blocker_buttons(pid: i32, elements: &mut Vec<ObservedElement>) {
    let deadline = Instant::now() + Duration::from_millis(500);
    let candidates = elements
        .iter()
        .filter(|element| {
            element.role.as_deref() == Some("AXSheet")
                || (element.role.as_deref() == Some("AXWindow") && element.modal == Some(true))
        })
        .map(|element| (element.id.clone(), element.depth))
        .take(4)
        .collect::<Vec<_>>();
    let mut known = elements.iter().map(|element| element.id.clone()).collect::<HashSet<_>>();
    for (blocker_id, depth) in candidates {
        if Instant::now() >= deadline {
            break;
        }
        let Some(root) = wait_retained_element(pid, &blocker_id) else {
            continue;
        };
        let mut budget = NativeAxReadBudget::successor(deadline);
        budget.per_read = Duration::from_millis(100);
        let mut found = Vec::new();
        for name in ["AXDefaultButton", "AXCancelButton"] {
            let attribute = AXAttribute::<CFType>::new(&CFString::new(name));
            if let Some(button) = budget
                .read(&root, || root.attribute(&attribute))
                .and_then(|value| value.downcast::<AXUIElement>())
            {
                found.push(button);
            }
        }
        let mut pending = std::collections::VecDeque::from([(root.clone(), 0_usize)]);
        let mut reads = 0_usize;
        while let Some((element, level)) = pending.pop_front() {
            if reads >= 150 || found.len() >= 14 || budget.exhausted() {
                break;
            }
            reads += 1;
            let Some(children) = budget.read(&element, || element.children()) else {
                continue;
            };
            for child in children.iter() {
                let role = budget
                    .read(&child, || child.role())
                    .map(|value| value.to_string())
                    .unwrap_or_default();
                if role == "AXButton" {
                    let subrole = budget
                        .read(&child, || child.subrole())
                        .map(|value| value.to_string())
                        .unwrap_or_default();
                    let titled = budget
                        .read(&child, || child.title())
                        .is_some_and(|title| !title.to_string().trim().is_empty());
                    if titled && !crate::blockers::summary::WINDOW_CONTROLS.contains(&subrole.as_str()) {
                        found.push(child.clone());
                    }
                } else if level < 6
                    && role != "AXSheet"
                    && !crate::blockers::summary::CONTENT.contains(&role.as_str())
                    && !crate::blockers::summary::INPUTS.contains(&role.as_str())
                {
                    pending.push_back((child.clone(), level + 1));
                }
            }
        }
        for button in found {
            if !known.insert(stable_element_id(pid, &button)) {
                continue;
            }
            if let Some(mut row) = wait_event_element(pid, &button) {
                row.parent_id = Some(blocker_id.clone());
                row.depth = depth + 1;
                elements.push(row);
            }
        }
    }
}

/// A button whose observed parent is a sheet or an app-modal window: a blocker's decision button.
fn blocker_button_row(rows: &[ObservedElement], element: &ObservedElement) -> bool {
    element.role.as_deref() == Some("AXButton")
        && element
            .parent_id
            .as_deref()
            .and_then(|parent| rows.iter().find(|row| row.id == parent))
            .is_some_and(|parent| {
                parent.role.as_deref() == Some("AXSheet")
                    || (parent.role.as_deref() == Some("AXWindow") && parent.modal == Some(true))
            })
}
