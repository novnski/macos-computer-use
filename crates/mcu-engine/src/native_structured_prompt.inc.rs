// Only protected system owners and static text establish a pending Automation prompt. A timeout
// or an unreadable tree never does. Text is matched transiently; no controls or editable values
// are read and no security UI is acted upon.
pub(super) fn structured_pending_prompt(target: &RunningApplication) -> Option<serde_json::Value> {
    if !unsafe { AXIsProcessTrusted() } {
        return None;
    }
    let mut budget = NativeAxReadBudget::successor(Instant::now() + Duration::from_millis(500));
    budget.per_read = Duration::from_millis(100);
    let list = copy_window_info(
        kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements,
        kCGNullWindowID,
    )?;
    let rows: CFArray<CFDictionary<CFString, CFType>> =
        unsafe { CFArray::wrap_under_get_rule(list.as_concrete_TypeRef()) };
    let owner_key = unsafe { CFString::wrap_under_get_rule(kCGWindowOwnerPID) };
    let mut pids = HashSet::new();
    for row in rows.iter() {
        if let Some(pid) = dictionary_number(&row, &owner_key).and_then(|n| i32::try_from(n).ok()) {
            pids.insert(pid);
        }
    }
    for pid in pids {
        if budget.exhausted() {
            return None;
        }
        let Some(native) = NSRunningApplication::runningApplicationWithProcessIdentifier(pid)
        else {
            continue;
        };
        let owner = RunningApplication {
            pid,
            name: native
                .localizedName()
                .map(|n| n.to_string())
                .unwrap_or_default(),
            bundle_id: native.bundleIdentifier().map(|b| b.to_string()),
            active: false,
            activation_policy: ActivationPolicy::Accessory,
        };
        if protected_kind(&owner).is_none() {
            continue;
        }
        let root = AXUIElement::application(pid);
        let Some(windows) = budget.read_structural(&root, false, || root.windows()) else {
            continue;
        };
        for window in windows.iter() {
            let mut seen = Vec::new();
            let (mut helper, mut app) = (false, false);
            structured_prompt_text(
                &window,
                &target.name,
                0,
                &mut budget,
                &mut seen,
                &mut helper,
                &mut app,
            );
            if helper && app {
                return Some(
                    serde_json::json!({"helper":"macOS Computer Use Scripts","target":target.name,"owner":{"pid":owner.pid,"name":owner.name,"bundleId":owner.bundle_id},"observed":"visible_protected_static_text"}),
                );
            }
        }
    }
    None
}
fn structured_prompt_text(
    element: &AXUIElement,
    target: &str,
    depth: usize,
    budget: &mut NativeAxReadBudget,
    seen: &mut Vec<AXUIElement>,
    helper: &mut bool,
    app: &mut bool,
) {
    if budget.exhausted() || depth > 14 || seen.len() >= 200 || (*helper && *app) {
        return;
    }
    if seen
        .iter()
        .any(|prior| unsafe { CFEqual(prior.as_CFTypeRef(), element.as_CFTypeRef()) != 0 })
    {
        return;
    }
    seen.push(element.clone());
    let Some(role) = budget.read_structural(element, false, || element.role()) else {
        return;
    };
    let subrole = budget.read_structural(element, true, || element.subrole());
    if subrole.as_ref().map(|v| v.to_string()).as_deref() == Some(kAXSecureTextFieldSubrole) {
        return;
    }
    match role.to_string().as_str() {
        "AXStaticText" => {
            let Some(value) = budget.read_structural(element, false, || element.value()) else {
                return;
            };
            let Some(text) = value.downcast::<CFString>() else {
                return;
            };
            if text.char_len() > 4096 {
                return;
            }
            let text = text.to_string();
            *helper |= text.contains("macOS Computer Use Scripts");
            *app |= !target.is_empty() && text.contains(target);
        }
        "AXButton" | "AXPopUpButton" | "AXMenuButton" | "AXTextField" | "AXTextArea"
        | "AXSearchField" | "AXComboBox" | "AXImage" => {}
        _ => {
            if let Some(children) = budget.read_structural(element, false, || element.children()) {
                for child in children.iter() {
                    structured_prompt_text(&child, target, depth + 1, budget, seen, helper, app);
                }
            }
        }
    }
}

/// The Scripts helper's Automation prompt drawn by this protected owner, whatever app it names.
/// Read only when a request targeting the owner is already refused; static text only.
pub(super) fn protected_owner_prompt(owner: &RunningApplication) -> Option<serde_json::Value> {
    if !unsafe { AXIsProcessTrusted() } {
        return None;
    }
    let mut budget = NativeAxReadBudget::successor(Instant::now() + Duration::from_millis(300));
    budget.per_read = Duration::from_millis(100);
    let root = AXUIElement::application(owner.pid);
    let windows = budget.read_structural(&root, false, || root.windows())?;
    for window in windows.iter() {
        let mut seen = Vec::new();
        let (mut helper, mut app) = (false, false);
        structured_prompt_text(&window, "", 0, &mut budget, &mut seen, &mut helper, &mut app);
        if helper {
            return Some(
                serde_json::json!({"helper":"macOS Computer Use Scripts","owner":{"pid":owner.pid,"name":owner.name,"bundleId":owner.bundle_id},"observed":"visible_protected_static_text"}),
            );
        }
    }
    None
}
