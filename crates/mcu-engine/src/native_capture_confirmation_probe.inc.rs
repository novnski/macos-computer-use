    // Dedicated probe: unlike a blocker summary this never reads button labels, editable values,
    // window titles or secure children. Static text is matched transiently and never returned.
    fn capture_confirmation_probe() -> CapturePromptState {
        let mut budget = NativeAxReadBudget::successor(Instant::now() + Duration::from_millis(500));
        budget.per_read = Duration::from_millis(100);
        let Some(rows) = copy_window_info(kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements, kCGNullWindowID) else {
            return CapturePromptState::Indeterminate;
        };
        // SAFETY: CoreGraphics returns property-list dictionaries, retained by this get wrapper.
        let rows: CFArray<CFDictionary<CFString, CFType>> = unsafe { CFArray::wrap_under_get_rule(rows.as_concrete_TypeRef()) };
        let owner_key = unsafe { CFString::wrap_under_get_rule(kCGWindowOwnerPID) };
        let mut visible_pids = HashSet::new();
        for row in rows.iter() {
            if let Some(pid) = dictionary_number(&row, &owner_key).and_then(|pid| i32::try_from(pid).ok()) {
                visible_pids.insert(pid);
            }
        }
        let process_name = NSProcessInfo::processInfo().processName().to_string().to_lowercase();
        let mut incomplete = false;
        for pid in visible_pids {
            if budget.exhausted() { return CapturePromptState::Indeterminate; }
            let Some(candidate) = NSRunningApplication::runningApplicationWithProcessIdentifier(pid) else { continue; };
            // Security agents may use activationPolicy=prohibited. Normal app discovery omits
            // them, so form only the identity needed by the shared protection classifier here.
            let app = RunningApplication {
                pid,
                name: String::new(),
                bundle_id: candidate.bundleIdentifier().map(|value| value.to_string()),
                active: false,
                activation_policy: ActivationPolicy::Accessory,
            };
            if protected_kind(&app).is_none() { continue; }
            let root = AXUIElement::application(app.pid);
            let Some(windows) = budget.read_structural(&root, false, || root.windows()) else {
                incomplete = true;
                continue;
            };
            // An on-screen protected owner with no readable AX windows is not proof of absence.
            if windows.is_empty() { incomplete = true; }
            let mut seen = Vec::new();
            for window in windows.iter() {
                if capture_confirmation_matches(&window, &process_name, 0, &mut budget, &mut seen) {
                    return CapturePromptState::Visible;
                }
                if budget.exhausted() || seen.len() >= 200 {
                    budget.structural_incomplete = true;
                    break;
                }
            }
        }
        if incomplete || !budget.structurally_complete() {
            CapturePromptState::Indeterminate
        } else {
            CapturePromptState::Absent
        }
    }

    fn capture_confirmation_matches(
        element: &AXUIElement,
        process_name: &str,
        depth: usize,
        budget: &mut NativeAxReadBudget,
        seen: &mut Vec<AXUIElement>,
    ) -> bool {
        if budget.exhausted() || depth > 14 || seen.len() >= 200 {
            budget.structural_incomplete = true;
            return false;
        }
        if seen.iter().any(|prior| unsafe { CFEqual(prior.as_CFTypeRef(), element.as_CFTypeRef()) != 0 }) {
            return false;
        }
        seen.push(element.clone());
        let Some(role) = budget.read_structural(element, false, || element.role()) else { return false; };
        let subrole = budget.read_structural(element, true, || element.subrole());
        if subrole.as_ref().map(|value| value.to_string()).as_deref() == Some(kAXSecureTextFieldSubrole) {
            return false;
        }
        match role.to_string().as_str() {
            "AXStaticText" => {
                let Some(value) = budget.read_structural(element, false, || element.value()) else { return false; };
                let Some(text) = value.downcast::<CFString>() else {
                    budget.structural_incomplete = true;
                    return false;
                };
                if text.char_len() > 4096 {
                    budget.structural_incomplete = true;
                    return false;
                }
                let text = text.to_string().to_lowercase();
                text.contains("macos computer use") || (!process_name.is_empty() && text.contains(process_name))
            },
            // Known terminal roles are never traversed or read for text. Missing children are
            // harmless only here; a structural/unknown role must provide its complete subtree.
            "AXButton" | "AXPopUpButton" | "AXMenuButton" | "AXTextField" | "AXTextArea" | "AXSearchField" | "AXComboBox" | "AXImage" => false,
            _ => {
                let Some(children) = budget.read_structural(element, false, || element.children()) else { return false; };
                for child in children.iter() {
                    if capture_confirmation_matches(&child, process_name, depth + 1, budget, seen) { return true; }
                    if budget.exhausted() || seen.len() >= 200 {
                        budget.structural_incomplete = true;
                        break;
                    }
                }
                false
            },
        }
    }
