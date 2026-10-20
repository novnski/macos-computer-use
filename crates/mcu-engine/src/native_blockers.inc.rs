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

/// Protected system-process windows from one front-to-back CoreGraphics snapshot. This path never
/// reads Accessibility from the protected pid, captures pixels, raises, focuses or mutates a window.
fn protected_blockers(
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
    let blockers = eligible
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
            })
        })
        .collect::<Vec<_>>();
    let scan = BlockerScanStatus {
        window_rows: windows.len(),
        eligible_rows: eligible.len(),
        protected_processes: protected_pids.len(),
        blockers: blockers.len(),
    };
    (blockers, Some(scan))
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
