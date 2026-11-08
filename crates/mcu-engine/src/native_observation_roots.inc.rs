/// The app's main window, then its focused window, then the rest in AXWindows order, as the
/// retained worker walked them (worker-health.md item 2): another window's unanswered pane must
/// cost its own subtree, not the main window behind it. Only listed windows are reordered, and a
/// single window needs no extra read.
fn main_windows_first(
    windows: &mut Vec<AXUIElement>,
    mut read: impl FnMut(bool) -> Option<AXUIElement>,
) {
    if windows.len() < 2 {
        return;
    }
    let mut front = 0;
    for focused in [false, true] {
        let Some(window) = read(focused) else { continue };
        let index = windows[front..].iter().position(|candidate| {
            // SAFETY: both retained AXUIElements are live Core Foundation objects.
            unsafe { CFEqual(candidate.as_CFTypeRef(), window.as_CFTypeRef()) != 0 }
        });
        if let Some(index) = index {
            let window = windows.remove(front + index);
            windows.insert(front, window);
            front += 1;
        }
    }
}

/// The walk roots, requested window first. A requested attached sheet (its own Quartz window, not
/// an AX window) moves its owning window first and is returned for the observation's window list.
fn perception_observation_roots(
    root: &AXUIElement,
    pid: i32,
    options: &ObserveOptions,
    budget: &mut NativeAxReadBudget,
    control: Option<&RequestControl>,
    window_ids: &mut HashMap<u64, u32>,
) -> Result<(Vec<AXUIElement>, Option<ObservedWindow>), EngineError> {
    let mut roots = budget
        .read_structural(root, true, || root.windows())
        .map(|windows| {
            windows
                .iter()
                .map(|window| window.clone())
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    main_windows_first(&mut roots, |focused| {
        if focused {
            budget.read(root, || root.focused_window())
        } else {
            budget.read(root, || root.main_window())
        }
    });
    if roots.is_empty() {
        if let Some(window) = budget
            .read_structural(root, true, || root.focused_window())
            .or_else(|| budget.read_structural(root, true, || root.main_window()))
        {
            roots.push(window);
        } else if let Some(children) = budget.read_structural(root, true, || root.children()) {
            for child in children.iter() {
                let role = budget
                    .read_structural(&child, false, || child.role())
                    .map(|role| role.to_string());
                if role.as_deref() != Some("AXMenuBar") {
                    roots.push(child.clone());
                }
                if budget.exhausted() {
                    break;
                }
            }
        }
    }
    if roots.len() > 6000 {
        return Err(EngineError::AccessibilityRead(
            "Window/root count exceeds bounded observation inventory".into(),
        ));
    }
    let mut requested_index = None;
    for (index, window) in roots.iter().enumerate() {
        if let Some(control) = control {
            control.check_before_dispatch()?;
        }
        if budget.exhausted() {
            break;
        }
        let id = budget
            .read(window, || {
                Ok::<_, accessibility::Error>(topology_window_id(window))
            })
            .flatten();
        if let Some(id) = id {
            window_ids.insert(unsafe { CFHash(window.as_CFTypeRef()) } as u64, id);
            if Some(id) == options.window_id {
                requested_index = Some(index);
            }
        }
    }
    let mut sheet_window = None;
    if let Some(id) = options.window_id
        && requested_index.is_none()
    {
        let checkpoint = || control.map_or(Ok(()), |control| control.check_before_dispatch());
        // An unreadable sheet walk leaves the ID unresolved (window_not_found) for a tree read;
        // the capture path itself refuses such a sheet as capture_privacy_incomplete.
        let resolved = match capture_sheet_window(&roots, pid, id, budget, &checkpoint) {
            Ok(resolved) => resolved,
            Err(EngineError::CapturePrivacyIncomplete(_)) => None,
            Err(error) => return Err(error),
        };
        if let Some((_, owner, bounds)) = resolved {
            requested_index = Some(owner);
            sheet_window = Some(ObservedWindow {
                window_id: id,
                title: String::new(),
                bounds: WindowBounds {
                    x: bounds.origin.x,
                    y: bounds.origin.y,
                    width: bounds.size.width,
                    height: bounds.size.height,
                },
                on_screen: capture_window_on_screen(id),
                match_strategy: "sheet".into(),
            });
        }
    }
    if options.window_id.is_some() {
        let index = requested_index.ok_or(EngineError::WindowNotFound)?;
        let window = roots.remove(index);
        roots.insert(0, window);
    }
    if options.include_menu_bar {
        let attribute =
            AXAttribute::<CFType>::new(&CFString::from_static_string(kAXMenuBarAttribute));
        if let Some(menu) = budget
            .read(root, || root.attribute(&attribute))
            .and_then(|value| value.downcast::<AXUIElement>())
        {
            roots.push(menu);
        }
    }
    Ok((roots, sheet_window))
}
