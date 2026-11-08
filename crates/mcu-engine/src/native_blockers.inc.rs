#[derive(Clone)]
struct ScreenWindow {
    id: u32,
    pid: i32,
    layer: i64,
    bounds: ElementFrame,
    title: String,
    alpha: f64,
    order: usize,
}

pub(super) fn blocker_snapshot(
    target: Option<RunningApplication>,
    limit: usize,
    max_depth: usize,
    observation_id: String,
    ttl: Duration,
    control: Option<&RequestControl>,
) -> Result<BlockerSnapshot, EngineError> {
    if !permissions().accessibility {
        return Err(EngineError::AccessibilityNotAllowed);
    }
    let checked_at = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
    let window_names_readable = permissions().screen_recording;
    if let Some(app) = target {
        if protected_kind(&app).is_some() {
            let (blockers, blocker_scan) = external_blockers(Some(&app));
            return Ok(BlockerSnapshot {
                target: Some(app),
                observation: None,
                blockers,
                blocker_scan,
                checked_at,
                window_names_readable,
            });
        }
        let mut observation = observe(
            &ObserveOptions::bounded(AppTarget::Pid { pid: app.pid }, limit, max_depth)
                .with_blockers(true)
                .passive_only(),
            observation_id,
            ttl,
            control,
        )?;
        attach_sheet_windows(&mut observation, app.pid);
        attach_automation_prompt(&mut observation, &app);
        return Ok(BlockerSnapshot {
            target: Some(app),
            observation: Some(observation),
            blockers: Vec::new(),
            blocker_scan: None,
            checked_at,
            window_names_readable,
        });
    }
    let (blockers, blocker_scan) = external_blockers(None);
    Ok(BlockerSnapshot {
        target: None,
        observation: None,
        blockers,
        blocker_scan,
        checked_at,
        window_names_readable,
    })
}

/// External blockers from one front-to-back CoreGraphics snapshot. Protected processes are never
/// AX-read. At most four overlapping ordinary pids share one short, passive AX read budget.
fn external_blockers(
    target: Option<&RunningApplication>,
) -> (Vec<Blocker>, Option<BlockerScanStatus>) {
    let windows = blocker_screen_windows();
    let target_windows = target
        .map(|app| {
            windows
                .iter()
                .filter(|window| window.pid == app.pid)
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    let eligible = windows
        .iter()
        .filter(|window| {
            window.pid != i32::try_from(std::process::id()).unwrap_or(-1)
                && window.alpha > 0.01
                && window.bounds.width >= 40.0
                && window.bounds.height >= 40.0
        })
        .collect::<Vec<_>>();
    let mut protected_pids = HashSet::new();
    let mut blockers = eligible
        .iter()
        .filter_map(|window| {
            let mut owner =
                NSRunningApplication::runningApplicationWithProcessIdentifier(window.pid)
                    .as_deref()
                    .and_then(application)?;
            let kind = protected_kind(&owner)?;
            protected_pids.insert(owner.pid);
            if owner.bundle_id.is_none()
                && let Some((_, bundle)) = PROTECTED_EXECUTABLES
                    .iter()
                    .find(|(name, _)| Some(*name) == executable_name(window.pid).as_deref())
            {
                owner.bundle_id = Some((*bundle).to_string());
            }
            let (blocks_target, reason) = blocker_relation(window, target, &target_windows);
            Some(Blocker {
                kind,
                scope: "system".to_string(),
                owner_bundle_id: owner.bundle_id.unwrap_or_default(),
                owner_pid: owner.pid,
                owner_name: owner.name,
                window_id: Some(window.id),
                parent_window_id: None,
                title: window.title.chars().take(200).collect(),
                message: String::new(),
                buttons: Vec::new(),
                button_element_ids: Vec::new(),
                blocks_target,
                agent_may_dismiss: false,
                protected: true,
                reason,
                style: None,
                bounds: Some(window.bounds),
                has_secure_field: false,
                role: None,
                subrole: None,
                layer: Some(window.layer),
                readable: false,
                text_truncated: false,
                file_panel: false,
                close_button: false,
                close_button_element_id: None,
                automation_prompt: None,
            })
        })
        .collect::<Vec<_>>();
    let mut settings_pids = HashSet::new();
    let mut settings_owners = Vec::new();
    for window in &eligible {
        if settings_pids.len() >= 2 || settings_pids.contains(&window.pid) {
            continue;
        }
        let Some(owner) = NSRunningApplication::runningApplicationWithProcessIdentifier(window.pid)
            .as_deref()
            .and_then(application) else {
            continue;
        };
        if is_settings_app(&owner) {
            settings_pids.insert(owner.pid);
            settings_owners.push(owner);
        }
    }
    let mut settings_budget =
        NativeAxReadBudget::new(Instant::now() + Duration::from_secs(2));
    let mut settings_sheets = 0;
    let mut settings_file_panels_skipped = 0;
    for owner in &settings_owners {
        let (mut found, skipped) = settings_sheet_blockers(
            owner,
            &eligible,
            target,
            &target_windows,
            &mut settings_budget,
        );
        settings_sheets += found.len();
        settings_file_panels_skipped += skipped;
        blockers.append(&mut found);
        if settings_budget.exhausted() {
            break;
        }
    }
    let mut foreign_pids = HashSet::new();
    let mut foreign_modal_blockers = 0;
    let mut budget = NativeAxReadBudget::new(Instant::now() + Duration::from_secs(1));
    if target.is_some() {
        for window in &eligible {
            if budget.exhausted() || foreign_modal_blockers >= 6 {
                break;
            }
            if target.is_some_and(|app| app.pid == window.pid)
                || !target_windows.iter().any(|candidate| {
                    candidate.order > window.order
                        && intersects(candidate.bounds, window.bounds)
                })
            {
                continue;
            }
            let Some(owner) = NSRunningApplication::runningApplicationWithProcessIdentifier(
                window.pid,
            )
            .as_deref()
            .and_then(application) else {
                continue;
            };
            if protected_kind(&owner).is_some()
                || is_settings_app(&owner)
                || is_system_ui_surface(&owner)
                || is_worker(&owner)
            {
                continue;
            }
            if !foreign_pids.contains(&owner.pid) && foreign_pids.len() >= 4 {
                continue;
            }
            foreign_pids.insert(owner.pid);
            if let Some(blocker) = foreign_modal_blocker(window, &owner, &mut budget) {
                blockers.push(blocker);
                foreign_modal_blockers += 1;
            }
        }
    }
    let scan = BlockerScanStatus {
        window_rows: windows.len(),
        eligible_rows: eligible.len(),
        protected_processes: protected_pids.len(),
        foreign_processes: foreign_pids.len(),
        foreign_modal_blockers,
        settings_processes: settings_pids.len(),
        settings_sheets,
        settings_file_panels_skipped,
        timed_out_reads: budget
            .timed_out()
            .saturating_add(settings_budget.timed_out()),
        blockers: blockers.len(),
    };
    (blockers, Some(scan))
}

fn foreign_modal_blocker(
    window: &ScreenWindow,
    owner: &RunningApplication,
    budget: &mut NativeAxReadBudget,
) -> Option<Blocker> {
    let root = AXUIElement::application(owner.pid);
    let candidates = budget
        .read(&root, || root.windows())?
        .iter()
        .map(|element| element.clone())
        .collect::<Vec<_>>();
    for element in candidates {
        if budget.exhausted() {
            return None;
        }
        let role = budget
            .read(&element, || element.role())
            .map(|value| value.to_string())?;
        let subrole = budget
            .read(&element, || element.subrole())
            .map(|value| value.to_string());
        let title = budget
            .read(&element, || element.title())
            .map(|value| value.to_string())
            .unwrap_or_default();
        let frame = frame_budgeted(&element, budget)?;
        if (frame.width - window.bounds.width).abs() >= 2.0
            || (frame.height - window.bounds.height).abs() >= 2.0
            || (!title.is_empty() && !window.title.is_empty() && title != window.title)
        {
            continue;
        }
        let attribute = AXAttribute::<CFType>::new(&CFString::new("AXModal"));
        let modal = budget
            .read(&element, || element.attribute(&attribute))
            .and_then(|value| value.downcast::<CFBoolean>())
            .is_some_and(bool::from);
        if !modal
            && !subrole
                .as_deref()
                .is_some_and(|value| matches!(value, "AXDialog" | "AXSystemDialog"))
        {
            continue;
        }
        let summary = foreign_summary(&element, budget);
        return Some(Blocker {
            kind: "other_process_modal".to_string(),
            scope: "visual".to_string(),
            owner_bundle_id: owner.bundle_id.clone().unwrap_or_default(),
            owner_pid: owner.pid,
            owner_name: owner.name.clone(),
            window_id: Some(window.id),
            parent_window_id: None,
            title: title.chars().take(200).collect(),
            message: summary.message(&title),
            buttons: summary.buttons,
            button_element_ids: Vec::new(),
            blocks_target: false,
            agent_may_dismiss: true,
            protected: false,
            reason: "occludes_target_window".to_string(),
            style: None,
            bounds: Some(window.bounds),
            has_secure_field: summary.secure,
            role: Some(role),
            subrole,
            layer: Some(window.layer),
            readable: true,
            text_truncated: summary.truncated,
            file_panel: false,
            close_button: false,
            close_button_element_id: None,
            automation_prompt: None,
        });
    }
    None
}

#[derive(Default)]
struct ForeignSummary {
    texts: Vec<String>,
    buttons: Vec<String>,
    secure: bool,
    truncated: bool,
    nodes: usize,
}

impl ForeignSummary {
    fn message(&self, title: &str) -> String {
        self.texts
            .iter()
            .filter(|text| text.as_str() != title)
            .cloned()
            .collect::<Vec<_>>()
            .join("\n")
            .chars()
            .take(600)
            .collect()
    }
}

fn foreign_summary(element: &AXUIElement, budget: &mut NativeAxReadBudget) -> ForeignSummary {
    let mut summary = ForeignSummary::default();
    scan_foreign(element, 0, budget, &mut summary);
    summary
}

fn scan_foreign(
    element: &AXUIElement,
    depth: usize,
    budget: &mut NativeAxReadBudget,
    summary: &mut ForeignSummary,
) {
    if budget.exhausted() || depth > 14 || summary.nodes >= 200 {
        summary.truncated = true;
        return;
    }
    summary.nodes += 1;
    let role = budget
        .read(element, || element.role())
        .map(|value| value.to_string())
        .unwrap_or_default();
    let secure = budget
        .read(element, || element.subrole())
        .map(|value| value.to_string())
        .as_deref()
        == Some(kAXSecureTextFieldSubrole);
    if secure {
        summary.secure = true;
        return;
    }
    if matches!(role.as_str(), "AXButton" | "AXPopUpButton" | "AXMenuButton") {
        if summary.buttons.len() < 8
            && let Some(title) = budget
                .read(element, || element.title())
                .map(|value| value.to_string())
                .filter(|value| !value.is_empty())
        {
            summary.buttons.push(title.chars().take(80).collect());
        }
        return;
    }
    if matches!(
        role.as_str(),
        "AXTextField" | "AXTextArea" | "AXSearchField" | "AXComboBox"
    ) {
        return;
    }
    if role == "AXStaticText" {
        if summary.texts.len() < 40
            && let Some(text) = budget
                .read(element, || element.value())
                .and_then(scalar_value)
                .map(|value| value.trim().to_string())
                .filter(|value| !value.is_empty())
        {
            summary.texts.push(text.chars().take(300).collect());
        }
        return;
    }
    let Some(children) = budget.read(element, || element.children()) else {
        return;
    };
    for child in children.iter() {
        scan_foreign(&child, depth + 1, budget, summary);
        if budget.exhausted() {
            summary.truncated = true;
            break;
        }
    }
}

fn blocker_relation(
    window: &ScreenWindow,
    target: Option<&RunningApplication>,
    target_windows: &[&ScreenWindow],
) -> (bool, String) {
    let Some(target) = target else {
        return (false, "on_screen".to_string());
    };
    if window.pid == target.pid {
        return (true, "target_is_system_ui".to_string());
    }
    if target_windows.iter().any(|candidate| {
        candidate.order > window.order && intersects(candidate.bounds, window.bounds)
    }) {
        return (true, "covers_target_window".to_string());
    }
    (false, "on_screen".to_string())
}

fn intersects(left: ElementFrame, right: ElementFrame) -> bool {
    left.x < right.x + right.width
        && right.x < left.x + left.width
        && left.y < right.y + right.height
        && right.y < left.y + left.height
}

fn blocker_screen_windows() -> Vec<ScreenWindow> {
    let Some(list) = copy_window_info(
        kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements,
        kCGNullWindowID,
    ) else {
        return Vec::new();
    };
    // SAFETY: CGWindowListCopyWindowInfo returns an array of property-list dictionaries. `list`
    // retains the array for this function; the typed get-rule wrapper retains the same object.
    let descriptions: CFArray<CFDictionary<CFString, CFType>> = unsafe {
        CFArray::wrap_under_get_rule(list.as_concrete_TypeRef())
    };
    // SAFETY: these are immortal CoreGraphics key constants, retained for this local snapshot.
    let owner_key = unsafe { CFString::wrap_under_get_rule(kCGWindowOwnerPID) };
    let layer_key = unsafe { CFString::wrap_under_get_rule(kCGWindowLayer) };
    let number_key = unsafe { CFString::wrap_under_get_rule(kCGWindowNumber) };
    let bounds_key = unsafe { CFString::wrap_under_get_rule(kCGWindowBounds) };
    let title_key = unsafe { CFString::wrap_under_get_rule(kCGWindowName) };
    let alpha_key = unsafe { CFString::wrap_under_get_rule(kCGWindowAlpha) };
    descriptions
        .iter()
        .enumerate()
        .filter_map(|(order, description)| {
            let pid = dictionary_number(&description, &owner_key)
                .and_then(|value| i32::try_from(value).ok())?;
            let id = dictionary_number(&description, &number_key)
                .and_then(|value| u32::try_from(value).ok())?;
            let layer = dictionary_number(&description, &layer_key)?;
            let bounds = description
                .find(&bounds_key)
                .and_then(|value| value.downcast::<CFDictionary>())
                .and_then(|value| CGRect::from_dict_representation(&value))?;
            Some(ScreenWindow {
                id,
                pid,
                layer,
                bounds: ElementFrame {
                    x: bounds.origin.x,
                    y: bounds.origin.y,
                    width: bounds.size.width,
                    height: bounds.size.height,
                },
                title: dictionary_string(&description, &title_key).unwrap_or_default(),
                alpha: dictionary_f64(&description, &alpha_key).unwrap_or(1.0),
                order,
            })
        })
        .collect()
}

fn dictionary_f64(
    dictionary: &CFDictionary<CFString, CFType>,
    key: &CFString,
) -> Option<f64> {
    dictionary.find(key)?.downcast::<CFNumber>()?.to_f64()
}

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
