#[derive(Clone, Copy)]
struct SystemCGWindow {
    id: u32,
    bounds: WindowBounds,
    on_screen: Option<bool>,
    layer: i64,
}

fn system_cg_windows(pid: i32, on_screen: bool) -> Result<Vec<SystemCGWindow>, EngineError> {
    let options = kCGWindowListExcludeDesktopElements
        | if on_screen {
            kCGWindowListOptionOnScreenOnly
        } else {
            0
        };
    let list = create_window_list(options, kCGNullWindowID).ok_or(EngineError::WindowNotFound)?;
    let descriptions = create_description_from_array(list).ok_or(EngineError::WindowNotFound)?;
    if descriptions.len() > 4096 {
        return Err(EngineError::AccessibilityRead(
            "window_server_limit_exceeded".into(),
        ));
    }
    let owner = unsafe { CFString::wrap_under_get_rule(kCGWindowOwnerPID) };
    let layer = unsafe { CFString::wrap_under_get_rule(kCGWindowLayer) };
    let number = unsafe { CFString::wrap_under_get_rule(kCGWindowNumber) };
    let frame = unsafe { CFString::wrap_under_get_rule(kCGWindowBounds) };
    let visible = unsafe { CFString::wrap_under_get_rule(kCGWindowIsOnscreen) };
    let mut windows = Vec::new();
    for row in descriptions.iter() {
        if dictionary_number(&row, &owner) != Some(i64::from(pid)) {
            continue;
        }
        let Some(id) = dictionary_number(&row, &number).and_then(|id| u32::try_from(id).ok())
        else {
            continue;
        };
        let Some(rect) = row
            .find(&frame)
            .and_then(|value| value.downcast::<CFDictionary>())
            .and_then(|value| CGRect::from_dict_representation(&value))
        else {
            continue;
        };
        let bounds = WindowBounds {
            x: rect.origin.x,
            y: rect.origin.y,
            width: rect.size.width,
            height: rect.size.height,
        };
        if !system_finite(bounds) {
            continue;
        }
        windows.push(SystemCGWindow {
            id,
            bounds,
            on_screen: dictionary_bool(&row, &visible),
            layer: dictionary_number(&row, &layer).unwrap_or(i64::MIN),
        });
    }
    Ok(windows)
}

// Desktop and menu reads retain the shared structural-read deadline semantics.
fn system_bool(
    element: &AXUIElement,
    name: &'static str,
    budget: &mut NativeAxReadBudget,
) -> Option<bool> {
    let attribute = AXAttribute::<CFType>::new(&CFString::from_static_string(name));
    budget
        .read_structural(element, false, || element.attribute(&attribute))?
        .downcast::<CFBoolean>()
        .map(bool::from)
}

fn system_optional_bool(
    element: &AXUIElement,
    name: &'static str,
    budget: &mut NativeAxReadBudget,
) -> Option<bool> {
    budget
        .read(element, || {
            element.attribute(&AXAttribute::<CFType>::new(&CFString::from_static_string(
                name,
            )))
        })
        .and_then(|value| value.downcast::<CFBoolean>())
        .map(bool::from)
}

fn system_match_cg_windows(pid: i32, windows: &mut [SystemWindow]) -> Result<(), EngineError> {
    let rows = system_cg_windows(pid, false)?;
    let mut claimed = HashSet::new();
    for window in windows.iter_mut() {
        let exact = window.window_id;
        let candidates = rows
            .iter()
            .filter(|row| {
                if let Some(id) = exact {
                    row.id == id
                } else {
                    row.layer == 0 && system_bounds_equal(row.bounds, window.bounds)
                }
            })
            .collect::<Vec<_>>();
        if candidates.len() != 1 {
            window.match_strategy = if candidates.len() > 1 {
                "ambiguous_frame"
            } else {
                "unmatched"
            }
            .into();
            window.actionable = false;
            continue;
        }
        let row = candidates[0];
        if !claimed.insert(row.id) {
            window.actionable = false;
            window.match_strategy = "ambiguous_frame".into();
            continue;
        }
        if (row.bounds.width - window.bounds.width).abs() > 2.0
            || (row.bounds.height - window.bounds.height).abs() > 2.0
        {
            window.actionable = false;
            window.match_strategy = "frame_changed".into();
            continue;
        }
        window.window_id = Some(row.id);
        window.quartz_bounds = Some(row.bounds);
        window.on_screen = row.on_screen;
        window.display_id = desktop_display_for(row.bounds);
        window.space_ids = desktop_window_spaces(row.id);
        window.match_strategy = if exact.is_some() {
            "window_id"
        } else {
            "frame"
        }
        .into();
    }
    let mut ids = HashMap::<u32, usize>::new();
    for window in windows.iter() {
        if let Some(id) = window.window_id {
            *ids.entry(id).or_default() += 1;
        }
    }
    for window in windows.iter_mut() {
        if window
            .window_id
            .is_some_and(|id| windows_id_count(id, &rows) != 1 || ids.get(&id).copied() != Some(1))
        {
            window.actionable = false;
        }
    }
    Ok(())
}

fn windows_id_count(id: u32, rows: &[SystemCGWindow]) -> usize {
    rows.iter().filter(|row| row.id == id).count()
}

fn system_window_order(pid: i32, control: &RequestControl) -> Result<Vec<u32>, EngineError> {
    system_passive_read(control, Duration::from_millis(200), move |_| {
        system_cg_windows(pid, true).map(|rows| {
            rows.into_iter()
                .filter(|row| row.layer == 0)
                .map(|row| row.id)
                .collect()
        })
    })
}

fn system_window_focused(pid: i32, id: &str, control: &RequestControl) -> Option<bool> {
    let id = id.to_string();
    system_passive_read(control, Duration::from_millis(200), move |control| {
        let root = AXUIElement::application(pid);
        root.set_messaging_timeout(system_action_timeout(control, 0.1)?)
            .map_err(|_| EngineError::AccessibilityRead("window_focus_timeout".into()))?;
        let window = root
            .focused_window()
            .map_err(|_| EngineError::AccessibilityRead("window_focus_unavailable".into()))?;
        Ok(stable_element_id(pid, &window) == id)
    })
    .ok()
}

fn system_window_sheet(element: &AXUIElement, control: &RequestControl) -> Option<bool> {
    let deadline = Instant::now()
        + control
            .remaining()
            .unwrap_or(Duration::from_millis(200))
            .min(Duration::from_millis(200));
    let mut budget = NativeAxReadBudget::successor(deadline);
    let children = budget.read_structural(element, false, || element.children())?;
    if children.len() > 256 {
        return None;
    }
    for child in children.iter() {
        let role = budget.read_structural(&child, false, || child.role())?;
        if role.to_string() == "AXSheet" {
            return Some(true);
        }
    }
    budget.structurally_complete().then_some(false)
}
