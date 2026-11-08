// Only protected system owners and static text establish a pending Automation prompt. A timeout
// or an unreadable tree never does. Text is matched transiently; no controls or editable values
// are read and no security UI is acted upon.
const AUTOMATION_PROMPT_HELPER: &str = "macOS Computer Use Scripts";

pub(super) fn structured_pending_prompt(target: &RunningApplication) -> Option<serde_json::Value> {
    let mut found = None;
    automation_prompt_windows(Duration::from_millis(500), |owner, _window, texts| {
        if !target.name.is_empty() && texts.iter().any(|text| text.contains(&target.name)) {
            found = Some(
                serde_json::json!({"helper":AUTOMATION_PROMPT_HELPER,"target":target.name,"owner":{"pid":owner.pid,"name":owner.name,"bundleId":owner.bundle_id},"observed":"visible_protected_static_text"}),
            );
            return true;
        }
        false
    });
    found
}

/// Every on-screen Automation prompt that names the Scripts helper, whatever app it asks about,
/// for `macos_feedback.automationPrompts` and the menu-bar panel (docs/features/tool-loop.md,
/// section 9). The target is the other quoted name in the prompt's text; null when it names none.
pub(super) fn visible_automation_prompts() -> Vec<serde_json::Value> {
    let mut found = Vec::new();
    automation_prompt_windows(Duration::from_secs(1), |owner, window, texts| {
        found.push(serde_json::json!({
            "helper": AUTOMATION_PROMPT_HELPER,
            "target": automation_prompt_target(texts),
            "windowId": topology_window_id(window).unwrap_or(0),
            "owner": {"pid": owner.pid, "name": owner.name, "bundleId": owner.bundle_id},
            "observed": "visible_protected_static_text",
        }));
        found.len() >= 8
    });
    found
}

/// Visits each window of a protected on-screen owner whose static text names the Scripts helper,
/// until `visit` returns true or the read budget runs out.
fn automation_prompt_windows(
    limit: Duration,
    mut visit: impl FnMut(&RunningApplication, &AXUIElement, &[String]) -> bool,
) {
    if !unsafe { AXIsProcessTrusted() } {
        return;
    }
    let mut budget = NativeAxReadBudget::successor(Instant::now() + limit);
    budget.per_read = Duration::from_millis(100);
    let Some(list) = copy_window_info(
        kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements,
        kCGNullWindowID,
    ) else {
        return;
    };
    let rows: CFArray<CFDictionary<CFString, CFType>> =
        unsafe { CFArray::wrap_under_get_rule(list.as_concrete_TypeRef()) };
    let owner_key = unsafe { CFString::wrap_under_get_rule(kCGWindowOwnerPID) };
    let mut pids = Vec::new();
    for row in rows.iter() {
        if let Some(pid) = dictionary_number(&row, &owner_key).and_then(|n| i32::try_from(n).ok())
            && !pids.contains(&pid)
        {
            pids.push(pid);
        }
    }
    for pid in pids {
        if budget.exhausted() {
            return;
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
            let mut texts = Vec::new();
            structured_prompt_texts(&window, 0, &mut budget, &mut seen, &mut texts);
            if texts.iter().any(|text| text.contains(AUTOMATION_PROMPT_HELPER))
                && visit(&owner, &window, &texts)
            {
                return;
            }
        }
    }
}

/// The first quoted name in a text naming the helper that is not the helper itself.
fn automation_prompt_target(texts: &[String]) -> Option<String> {
    const PAIRS: [(char, char); 6] = [
        ('“', '”'),
        ('"', '"'),
        ('«', '»'),
        ('„', '“'),
        ('「', '」'),
        ('‘', '’'),
    ];
    for text in texts
        .iter()
        .filter(|text| text.contains(AUTOMATION_PROMPT_HELPER))
    {
        let mut rest = text.as_str();
        while let Some((index, open)) = rest.char_indices().find(|(_, c)| PAIRS.iter().any(|(o, _)| o == c)) {
            let close = PAIRS.iter().find(|(o, _)| *o == open).map(|(_, c)| *c).unwrap_or(open);
            let after = &rest[index + open.len_utf8()..];
            let Some(end) = after.find(close) else {
                break;
            };
            let name = after[..end].trim();
            if !name.is_empty() && name.chars().count() <= 120 && name != AUTOMATION_PROMPT_HELPER {
                return Some(name.to_owned());
            }
            rest = &after[end + close.len_utf8()..];
        }
    }
    None
}

fn structured_prompt_texts(
    element: &AXUIElement,
    depth: usize,
    budget: &mut NativeAxReadBudget,
    seen: &mut Vec<AXUIElement>,
    texts: &mut Vec<String>,
) {
    if budget.exhausted() || depth > 14 || seen.len() >= 200 || texts.len() >= 64 {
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
            texts.push(text.to_string());
        }
        "AXButton" | "AXPopUpButton" | "AXMenuButton" | "AXTextField" | "AXTextArea"
        | "AXSearchField" | "AXComboBox" | "AXImage" => {}
        _ => {
            if let Some(children) = budget.read_structural(element, false, || element.children()) {
                for child in children.iter() {
                    structured_prompt_texts(&child, depth + 1, budget, seen, texts);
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
        let mut texts = Vec::new();
        structured_prompt_texts(&window, 0, &mut budget, &mut seen, &mut texts);
        if texts.iter().any(|text| text.contains(AUTOMATION_PROMPT_HELPER)) {
            return Some(
                serde_json::json!({"helper":AUTOMATION_PROMPT_HELPER,"owner":{"pid":owner.pid,"name":owner.name,"bundleId":owner.bundle_id},"observed":"visible_protected_static_text"}),
            );
        }
    }
    None
}
