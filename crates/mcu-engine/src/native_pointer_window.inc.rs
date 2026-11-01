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
        return Err(EngineError::ElementChanged);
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
        return Err(EngineError::ElementChanged);
    }
    let id = stable_element_id(state.app.pid, window);
    let observed = state
        .elements
        .iter()
        .find(|row| row.id == id)
        .and_then(|row| row.frame)
        .ok_or(EngineError::ElementNotObserved)?;
    let current = frame(window).ok_or(EngineError::PointerWindowUnavailable)?;
    if !same_frame(Some(observed), Some(current)) {
        return Err(EngineError::ElementChanged);
    }
    if window
        .title()
        .ok()
        .map(|title| title.to_string())
        .unwrap_or_default()
        != expected.title
    {
        return Err(EngineError::ElementChanged);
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
    if !system_bounds_equal(current_bounds, expected.bounds)
        || (current.width - bounds.size.width).abs() > 1.0
        || (current.height - bounds.size.height).abs() > 1.0
    {
        return Err(EngineError::ElementChanged);
    }
    Ok((current, bounds))
}
