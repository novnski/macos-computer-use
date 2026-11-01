fn context_menu_budget(milliseconds: u64) -> NativeAxReadBudget {
    let mut budget =
        NativeAxReadBudget::successor(Instant::now() + Duration::from_millis(milliseconds));
    budget.per_read = Duration::from_millis(100);
    budget
}
fn context_owner(element: &AXUIElement, pid: i32) -> bool {
    let mut owner = 0;
    (unsafe { accessibility_sys::AXUIElementGetPid(element.as_concrete_TypeRef(), &raw mut owner) })
        == 0
        && owner == pid
}
fn context_find_menu(
    pid: i32,
    before: Option<&HashSet<u32>>,
    budget: &mut NativeAxReadBudget,
) -> Option<AXUIElement> {
    let root = AXUIElement::application(pid);
    if let Ok(children) = command_menu_children(budget, &root) {
        for child in children.into_iter().take(400) {
            if command_menu_role(budget, &child).ok().as_deref() == Some(kAXMenuRole)
                && context_owner(&child, pid)
            {
                return Some(child);
            }
        }
    }
    for window in blocker_screen_windows()
        .into_iter()
        .filter(|w| {
            w.pid == pid && w.layer > 0 && before.is_none_or(|before| !before.contains(&w.id))
        })
        .take(6)
    {
        if budget.exhausted() {
            break;
        }
        let point = CGPoint::new(
            window.bounds.x + window.bounds.width / 2.0,
            window.bounds.y + 12.0_f64.min(window.bounds.height / 2.0),
        );
        for root in [AXUIElement::application(pid), AXUIElement::system_wide()] {
            if budget.exhausted() {
                break;
            }
            let _ = root.set_messaging_timeout(0.1);
            let mut raw: AXUIElementRef = std::ptr::null_mut();
            let code = unsafe {
                AXUIElementCopyElementAtPosition(
                    root.as_concrete_TypeRef(),
                    point.x as f32,
                    point.y as f32,
                    &raw mut raw,
                )
            };
            let _ = root.set_messaging_timeout(0.0);
            if code != 0 || raw.is_null() {
                continue;
            }
            let mut current = unsafe { AXUIElement::wrap_under_create_rule(raw) };
            for _ in 0..8 {
                if !context_owner(&current, pid) || budget.exhausted() {
                    break;
                }
                if command_menu_role(budget, &current).ok().as_deref() == Some(kAXMenuRole) {
                    return Some(current);
                }
                let Some(parent) = budget.read(&current, || current.parent()) else {
                    break;
                };
                current = parent;
            }
        }
    }
    None
}
fn context_popup_ids(pid: i32, before: &HashSet<u32>) -> Vec<u32> {
    blocker_screen_windows()
        .into_iter()
        .filter(|w| w.pid == pid && w.layer > 0 && !before.contains(&w.id))
        .map(|w| w.id)
        .take(16)
        .collect()
}
fn context_visible(pid: i32, before: &HashSet<u32>) -> bool {
    context_find_menu(pid, Some(before), &mut context_menu_budget(200)).is_some()
        || !context_popup_ids(pid, before).is_empty()
}
fn context_rows(
    menu: &AXUIElement,
    depth: usize,
    remaining: &mut usize,
    budget: &mut NativeAxReadBudget,
    truncated: &mut bool,
) -> Vec<serde_json::Value> {
    let Ok(children) = command_menu_children(budget, menu) else {
        *truncated = true;
        return Vec::new();
    };
    let mut rows = Vec::new();
    for item in children {
        if *remaining == 0 || budget.exhausted() {
            *truncated = true;
            break;
        }
        *remaining -= 1;
        let title = match command_menu_string(budget, &item, "AXTitle") {
            Ok(title) => title.unwrap_or_default(),
            Err(_) => {
                *truncated = true;
                break;
            }
        };
        let mut row = serde_json::json!({"title":title.chars().take(300).collect::<String>()});
        if title.is_empty() {
            row["separator"] = serde_json::json!(true);
        }
        match command_menu_read(budget, &item, || item.enabled()) {
            Ok(Some(enabled)) => row["enabled"] = serde_json::json!(bool::from(enabled)),
            Ok(None) => {}
            Err(_) => *truncated = true,
        }
        match command_menu_submenu(budget, &item) {
            Ok(Some(submenu)) if depth < 3 => {
                row["items"] = serde_json::json!(context_rows(
                    &submenu,
                    depth + 1,
                    remaining,
                    budget,
                    truncated
                ))
            }
            Ok(Some(_)) => *truncated = true,
            Ok(None) => {}
            Err(_) => *truncated = true,
        }
        rows.push(row);
    }
    rows
}
fn context_normalized(title: &str) -> String {
    title.trim().replace('…', "...")
}
fn context_path(
    menu: &AXUIElement,
    path: &[String],
    budget: &mut NativeAxReadBudget,
    checkpoint: &mut impl FnMut() -> Result<(), EngineError>,
) -> Result<AXUIElement, EngineError> {
    let mut level = menu.clone();
    for (index, title) in path.iter().enumerate() {
        checkpoint()?;
        let children = command_menu_children(budget, &level)?;
        if children.len() > 400 {
            return Err(EngineError::MenuSearchIncomplete);
        }
        let mut found = None;
        for item in children {
            checkpoint()?;
            let value = command_menu_string(budget, &item, "AXTitle")?.unwrap_or_default();
            if context_normalized(&value) == context_normalized(title) {
                if found.is_some() {
                    return Err(EngineError::AmbiguousMenuItem);
                }
                found = Some(item);
            }
        }
        let item = found.ok_or(EngineError::MenuItemNotFound)?;
        if !command_menu_read(budget, &item, || item.enabled())?.is_some_and(bool::from) {
            return Err(EngineError::MenuItemDisabled(path[..=index].join(" > ")));
        }
        if index + 1 < path.len() {
            level = command_menu_submenu(budget, &item)?.ok_or(EngineError::MenuItemNotFound)?;
        } else {
            if !command_menu_read(budget, &item, || item.enabled())?.is_some_and(bool::from) {
                return Err(EngineError::MenuItemDisabled(path.join(" > ")));
            }
            if command_menu_submenu(budget, &item)?.is_some() {
                return Err(EngineError::MenuItemNotCommand);
            }
            if !command_menu_read(budget, &item, || item.action_names())?
                .is_some_and(|names| names.iter().any(|name| name.to_string() == "AXPress"))
            {
                return Err(EngineError::ActionUnsupported("AXPress".into()));
            }
            return Ok(item);
        }
    }
    Err(EngineError::MenuItemNotFound)
}
fn context_cleanup(
    app: &RunningApplication,
    before: &HashSet<u32>,
    menu: Option<&AXUIElement>,
    grace: Duration,
) -> (bool, Option<String>) {
    let deadline = Instant::now() + Duration::from_secs(1);
    let started = Instant::now();
    let mut error = None;
    loop {
        if !context_visible(app.pid, before) {
            return (true, error);
        }
        if Instant::now() >= deadline {
            break;
        }
        if started.elapsed() >= grace {
            let found = context_find_menu(app.pid, Some(before), &mut context_menu_budget(150));
            if let Some(menu) = menu
                .or(found.as_ref())
                .filter(|menu| context_owner(menu, app.pid))
            {
                let _ = menu.set_messaging_timeout(0.1);
                if let Err(e) = menu.perform_action(&CFString::new("AXCancel")) {
                    error = Some(e.to_string());
                }
            }
        }
        std::thread::sleep(Duration::from_millis(30));
    }
    // Cleanup of only this call's popup remains allowed after Stop/cancellation. Verify process
    // identity without reapplying mutation policy, and send one balanced Escape pair to that PID.
    if system_native_application(app.pid)
        .and_then(|native| application(&native))
        .is_some_and(|live| live.bundle_id == app.bundle_id)
        && context_visible(app.pid, before)
    {
        if let Ok(source) = CGEventSource::new(CGEventSourceStateID::Private) {
            for down in [true, false] {
                if let Ok(event) = CGEvent::new_keyboard_event(source.clone(), 53, down) {
                    event.post_to_pid(app.pid);
                }
            }
        }
        std::thread::sleep(Duration::from_millis(200));
    }
    (!context_visible(app.pid, before), error)
}
