thread_local! {
    // Names the window gate that refused a pointer target on this thread. It only annotates a
    // refusal in the verified private VM; no decision reads it.
    static POINTER_REFUSAL_GATE: std::cell::Cell<Option<String>> = const { std::cell::Cell::new(None) };
}

fn pointer_element_changed(gate: String) -> EngineError {
    POINTER_REFUSAL_GATE.with(|slot| slot.set(Some(gate)));
    EngineError::ElementChanged
}

fn pointer_bounds_delta(a: WindowBounds, b: WindowBounds) -> String {
    format!(
        "{:.1},{:.1},{:.1},{:.1}",
        a.x - b.x,
        a.y - b.y,
        a.width - b.width,
        a.height - b.height
    )
}

fn pointer_frame_bounds(frame: ElementFrame) -> WindowBounds {
    WindowBounds {
        x: frame.x,
        y: frame.y,
        width: frame.width,
        height: frame.height,
    }
}

fn pointer_option_change<T: PartialEq>(
    name: &str,
    current: &Option<T>,
    expected: &Option<T>,
    changed: &mut Vec<String>,
) {
    if current != expected {
        let side = |value: &Option<T>| if value.is_some() { "present" } else { "absent" };
        changed.push(format!("{name}:{}>{}", side(expected), side(current)));
    }
}

/// Attribute names only, with whether each read was present, never the attribute's content.
fn pointer_changed_fields(current: &ObservedElement, expected: &ObservedElement) -> String {
    let mut changed = Vec::new();
    pointer_option_change("role", &current.role, &expected.role, &mut changed);
    pointer_option_change("subrole", &current.subrole, &expected.subrole, &mut changed);
    pointer_option_change("identifier", &current.identifier, &expected.identifier, &mut changed);
    pointer_option_change("title", &current.title, &expected.title, &mut changed);
    pointer_option_change("description", &current.description, &expected.description, &mut changed);
    pointer_option_change("text", &current.text, &expected.text, &mut changed);
    pointer_option_change("settable", &current.settable, &expected.settable, &mut changed);
    pointer_option_change("value", &current.value, &expected.value, &mut changed);
    pointer_option_change("fingerprint", &current.value_fingerprint, &expected.value_fingerprint, &mut changed);
    pointer_option_change("range", &current.selected_text_range, &expected.selected_text_range, &mut changed);
    if current.secure != expected.secure {
        changed.push("secure".to_string());
    }
    if !same_frame(current.frame, expected.frame) {
        changed.push(match (current.frame, expected.frame) {
            (Some(current), Some(expected)) => format!(
                "frame:{}",
                pointer_bounds_delta(pointer_frame_bounds(current), pointer_frame_bounds(expected))
            ),
            _ => "frame:absent".to_string(),
        });
    }
    if changed.is_empty() { "none".to_string() } else { changed.join("+") }
}

/// A later, read-only walk for a refusal that no window gate named. `changed=none` means the
/// mismatch did not persist long enough for this second read to see it. It cannot send input.
fn pointer_target_reread_detail(state: &StoredObservation, element_id: &str) -> String {
    let Some(expected) = state.elements.iter().find(|row| row.id == element_id) else {
        return "gate=target_walk;reread=expected_absent".to_string();
    };
    let pid = state.app.pid;
    let same_app = resolve_target(&AppTarget::Pid { pid })
        .is_ok_and(|app| app.name == state.app.name && app.bundle_id == state.app.bundle_id);
    let root = AXUIElement::application(pid);
    let mut rows = Vec::new();
    let mut truncated = false;
    let mut selected: Option<AXUIElement> = None;
    let mut cancelled: Option<EngineError> = None;
    let deadline = Instant::now() + Duration::from_secs(1);
    let mut budget = NativeAxReadBudget::new(deadline);
    let mut seen = HashSet::new();
    let roots = observation_roots(&root);
    {
        let mut traversal = Traversal {
            pid,
            budget: &mut budget,
            options: &state.options,
            rows: &mut rows,
            truncated: &mut truncated,
            wanted: Some(element_id),
            selected: &mut selected,
            deadline,
            seen: &mut seen,
            prior_child_counts: None,
            control: None,
            cancelled: &mut cancelled,
        };
        for entry in &roots {
            visit(entry, 0, None, &mut traversal);
            if traversal.selected.is_some() || traversal.rows.len() >= state.options.limit {
                break;
            }
        }
    }
    let changed = rows
        .iter()
        .find(|row| row.id == element_id)
        .map_or_else(|| "target_absent".to_string(), |current| pointer_changed_fields(current, expected));
    format!(
        "gate=target_walk;same_app={same_app};roots={};rows={};truncated={truncated};changed={changed}",
        roots.len(),
        rows.len()
    )
}

/// Verified private VM only: names the first gate behind a foreground pointer refusal. The
/// refusal, its code and its outcome stay the same, and nothing here can send input.
pub(super) fn pointer_refusal_diagnostic(
    error: EngineError,
    state: &StoredObservation,
    element_id: &str,
) -> EngineError {
    let gate = POINTER_REFUSAL_GATE.with(std::cell::Cell::take);
    if !matches!(error, EngineError::ElementChanged) || !crate::private_engine::private_vm_diagnostics()
    {
        return error;
    }
    let text = error.to_string();
    let message = text.strip_prefix("element_changed: ").unwrap_or(&text);
    let detail = gate.unwrap_or_else(|| pointer_target_reread_detail(state, element_id));
    EngineError::Remote {
        code: error.code().to_string(),
        message: format!("{message}; vm_diagnostic: {detail}"),
        outcome: error.outcome(),
    }
}

fn pointer_window_bounds(pid: i32, id: u32, visible: bool) -> Result<CGRect, EngineError> {
    let options = kCGWindowListExcludeDesktopElements
        | if visible {
            kCGWindowListOptionOnScreenOnly
        } else {
            0
        };
    let list = create_window_list(options, kCGNullWindowID).ok_or(EngineError::WindowNotFound)?;
    let descriptions = create_description_from_array(list).ok_or(EngineError::WindowNotFound)?;
    if descriptions.len() > 4096 {
        return Err(EngineError::PointerWindowUnavailable);
    }
    let owner = unsafe { CFString::wrap_under_get_rule(kCGWindowOwnerPID) };
    let number = unsafe { CFString::wrap_under_get_rule(kCGWindowNumber) };
    let bounds = unsafe { CFString::wrap_under_get_rule(kCGWindowBounds) };
    let layer = unsafe { CFString::wrap_under_get_rule(kCGWindowLayer) };
    let mut matching = descriptions
        .iter()
        .filter(|row| {
            dictionary_number(row, &owner) == Some(i64::from(pid))
                && dictionary_number(row, &number) == Some(i64::from(id))
                && dictionary_number(row, &layer) == Some(0)
        })
        .filter_map(|row| {
            row.find(&bounds)
                .and_then(|value| value.downcast::<CFDictionary>())
                .and_then(|value| CGRect::from_dict_representation(&value))
        });
    let rect = matching.next().ok_or(EngineError::WindowNotFound)?;
    if matching.next().is_some() {
        return Err(pointer_element_changed(format!("gate=window_row_duplicate;window={id}")));
    }
    Ok(rect)
}

pub(super) fn coordinate_window_at_point(
    state: &StoredObservation,
    x: f64,
    y: f64,
    window_id: Option<u32>,
    visible: bool,
) -> Result<ObservedWindow, EngineError> {
    let mut candidates = Vec::new();
    let mut inside_observed_frame = false;
    for row in state
        .elements
        .iter()
        .filter(|row| row.role.as_deref() == Some("AXWindow"))
    {
        let Some(frame) = row.frame else {
            continue;
        };
        if x < frame.x || y < frame.y || x >= frame.x + frame.width || y >= frame.y + frame.height {
            continue;
        }
        inside_observed_frame = true;
        let Some(element) = wait_retained_element(state.app.pid, &row.id) else {
            continue;
        };
        let Ok(window) = pointer_observed_window(state, &element) else {
            continue;
        };
        if window_id.is_some_and(|id| id != window.window_id) || visible && !window.on_screen {
            continue;
        }
        candidates.push(window.clone());
    }
    if candidates.is_empty() && !inside_observed_frame {
        return Err(EngineError::PointerOutsideWindow);
    }
    if candidates.len() != 1 {
        return Err(EngineError::InvalidInput(
            "point must identify one observed AX window; pass windowId when windows overlap".into(),
        ));
    }
    Ok(candidates.remove(0))
}

fn pointer_observed_window<'a>(
    state: &'a StoredObservation,
    window: &AXUIElement,
) -> Result<&'a ObservedWindow, EngineError> {
    if let Some(id) = topology_window_id(window) {
        return state
            .windows
            .iter()
            .find(|row| row.window_id == id)
            .ok_or(EngineError::ElementNotObserved);
    }
    let bounds = frame(window).ok_or(EngineError::PointerWindowUnavailable)?;
    let title = window
        .title()
        .ok()
        .map(|title| title.to_string())
        .unwrap_or_default();
    let mut candidates = state.windows.iter().filter(|row| {
        row.title == title
            && (row.bounds.width - bounds.width).abs() < 1.0
            && (row.bounds.height - bounds.height).abs() < 1.0
    });
    let row = candidates.next().ok_or(EngineError::ElementNotObserved)?;
    if candidates.next().is_some() {
        return Err(EngineError::ElementIdentityUnavailable);
    }
    Ok(row)
}

fn pointer_validate_window(
    state: &StoredObservation,
    window: &AXUIElement,
    expected: &ObservedWindow,
    visible: bool,
) -> Result<(ElementFrame, CGRect), EngineError> {
    window
        .set_messaging_timeout(0.2)
        .map_err(|_| EngineError::PointerWindowUnavailable)?;
    if topology_window_id(window).is_some_and(|id| id != expected.window_id) {
        return Err(pointer_element_changed(format!(
            "gate=window_id;window={}",
            expected.window_id
        )));
    }
    let id = stable_element_id(state.app.pid, window);
    let observed_row = state
        .elements
        .iter()
        .find(|row| row.id == id)
        .ok_or(EngineError::ElementNotObserved)?;
    let observed = observed_row.frame.ok_or(EngineError::ElementNotObserved)?;
    let current = frame(window).ok_or(EngineError::PointerWindowUnavailable)?;
    if !same_frame(Some(observed), Some(current)) {
        return Err(pointer_element_changed(format!(
            "gate=window_ax_frame;window={};ax_minus_observed={}",
            expected.window_id,
            pointer_bounds_delta(pointer_frame_bounds(current), pointer_frame_bounds(observed))
        )));
    }
    // Compare Accessibility with Accessibility. `expected.title` prefers CoreGraphics when that is
    // readable, and the two can name one window differently, so it would refuse a window whose
    // title never changed. A real title change still differs here.
    let current_title = window.title();
    let live_title = current_title
        .as_ref()
        .ok()
        .map(|title| title.to_string())
        .unwrap_or_default();
    if live_title != observed_row.title.as_deref().unwrap_or_default() {
        return Err(pointer_element_changed(format!(
            "gate=window_title;window={};ax_error={};live_chars={};observed_chars={}",
            expected.window_id,
            current_title.as_ref().err().map_or(0, precise_ax_code),
            live_title.chars().count(),
            observed_row.title.as_deref().unwrap_or_default().chars().count(),
        )));
    }
    let minimized = window
        .attribute(&AXAttribute::<CFType>::new(&CFString::from_static_string(
            "AXMinimized",
        )))
        .ok()
        .and_then(|value| value.downcast::<CFBoolean>())
        .map(bool::from);
    if minimized == Some(true) {
        return Err(EngineError::PointerWindowUnavailable);
    }
    let bounds = pointer_window_bounds(state.app.pid, expected.window_id, visible)?;
    let current_bounds = WindowBounds {
        x: bounds.origin.x,
        y: bounds.origin.y,
        width: bounds.size.width,
        height: bounds.size.height,
    };
    let bounds_moved = !system_bounds_equal(current_bounds, expected.bounds);
    if bounds_moved
        || (current.width - bounds.size.width).abs() > 1.0
        || (current.height - bounds.size.height).abs() > 1.0
    {
        return Err(pointer_element_changed(format!(
            "gate={};window={};on_screen={};cg_minus_observed={};cg_minus_ax={}",
            if bounds_moved { "window_cg_bounds" } else { "window_ax_cg_size" },
            expected.window_id,
            expected.on_screen,
            pointer_bounds_delta(current_bounds, expected.bounds),
            pointer_bounds_delta(current_bounds, pointer_frame_bounds(current))
        )));
    }
    Ok((current, bounds))
}
