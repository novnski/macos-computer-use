fn system_window_list(
    root: &AXUIElement,
    budget: &mut NativeAxReadBudget,
) -> Option<(Vec<AXUIElement>, bool)> {
    let key = CFString::from_static_string("AXWindows");
    let count = budget.read_structural(root, true, || {
        let mut count = 0;
        let error = unsafe {
            accessibility_sys::AXUIElementGetAttributeValueCount(
                root.as_concrete_TypeRef(),
                key.as_concrete_TypeRef(),
                &raw mut count,
            )
        };
        if error == 0 {
            Ok(count)
        } else {
            Err(accessibility::Error::Ax(error))
        }
    })?;
    if count <= 0 {
        return Some((Vec::new(), false));
    }
    let values = budget.read_structural(root, false, || {
        let mut values = std::ptr::null();
        let error = unsafe {
            accessibility_sys::AXUIElementCopyAttributeValues(
                root.as_concrete_TypeRef(),
                key.as_concrete_TypeRef(),
                0,
                count.min(64),
                &raw mut values,
            )
        };
        if error == 0 && !values.is_null() {
            Ok(unsafe { CFArray::<AXUIElement>::wrap_under_create_rule(values) })
        } else {
            Err(accessibility::Error::Ax(error))
        }
    })?;
    let complete = count == values.len();
    Some((
        values.iter().map(|value| (*value).clone()).collect(),
        count > 64 || !complete,
    ))
}

fn supplemental_system_window_id(
    window: &AXUIElement,
    budget: &mut NativeAxReadBudget,
) -> Option<u32> {
    budget
        .read(window, || {
            Ok::<_, accessibility::Error>(topology_window_id(window))
        })
        .flatten()
}

// AXWindows can omit a window on a different Space. Match the legacy inventory's
// main/focused lookup, with an exact native window ID for every supplemental candidate.
fn supplement_system_window_roots(
    root: &AXUIElement,
    elements: &mut Vec<AXUIElement>,
    budget: &mut NativeAxReadBudget,
    truncated: &mut bool,
    control: &RequestControl,
) -> Result<Vec<u32>, EngineError> {
    let mut ids = Vec::with_capacity(2);
    if *truncated {
        return Ok(ids);
    }
    for focused in [false, true] {
        control.check_before_dispatch()?;
        if budget.exhausted() {
            break;
        }
        let candidate = if focused {
            budget.read(root, || root.focused_window())
        } else {
            budget.read(root, || root.main_window())
        };
        let Some(window) = candidate else { continue };
        if elements.iter().any(|existing| {
            // SAFETY: both values are live retained Core Foundation AX proxies.
            unsafe { CFEqual(existing.as_CFTypeRef(), window.as_CFTypeRef()) != 0 }
        }) {
            continue;
        }
        control.check_before_dispatch()?;
        let Some(window_id) = supplemental_system_window_id(&window, budget) else {
            continue;
        };
        if elements.len() >= 64 {
            *truncated = true;
            break;
        }
        elements.push(window);
        ids.push(window_id);
    }
    Ok(ids)
}
