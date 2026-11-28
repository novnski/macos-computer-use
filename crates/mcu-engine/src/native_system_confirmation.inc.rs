fn system_set_geometry(
    element: &AXUIElement,
    name: &'static str,
    kind: u32,
    value: *const c_void,
) -> Result<(), accessibility::Error> {
    let raw = unsafe { AXValueCreate(kind, value) };
    if raw.is_null() {
        return Err(accessibility::Error::NotFound);
    }
    let value = unsafe { CFType::wrap_under_create_rule(raw.cast()) };
    element.set_attribute(
        &AXAttribute::<CFType>::new(&CFString::from_static_string(name)),
        value,
    )
}

fn system_action_timeout(control: &RequestControl, cap: f32) -> Result<f32, EngineError> {
    control.check_before_dispatch()?;
    Ok(control
        .remaining()
        .map_or(cap, |remaining| remaining.as_secs_f32().min(cap)))
}

fn system_front_confirmed(pid: i32, control: &RequestControl) -> bool {
    system_passive_read(control, Duration::from_millis(150), move |control| {
        Ok(system_front_confirmed_inner(pid, control))
    })
    .unwrap_or(false)
}

fn system_front_confirmed_inner(pid: i32, control: &RequestControl) -> bool {
    if super::app_activation::frontmost_pid() != Some(pid) {
        return false;
    }
    let root = AXUIElement::system_wide();
    if !system_action_timeout(control, 0.1)
        .is_ok_and(|timeout| root.set_messaging_timeout(timeout).is_ok())
    {
        return false;
    }
    let attribute =
        AXAttribute::<CFType>::new(&CFString::from_static_string("AXFocusedApplication"));
    let Ok(value) = root.attribute(&attribute) else {
        return false;
    };
    let Some(focused) = value.downcast::<AXUIElement>() else {
        return false;
    };
    let mut focused_pid = 0;
    unsafe {
        accessibility_sys::AXUIElementGetPid(focused.as_concrete_TypeRef(), &raw mut focused_pid)
            == 0
            && focused_pid == pid
    }
}

fn system_window_is_raised(pid: i32, id: &str, control: &RequestControl) -> bool {
    let id = id.to_owned();
    system_passive_read(control, Duration::from_millis(150), move |control| {
        Ok(system_window_is_raised_inner(pid, &id, control))
    })
    .unwrap_or(false)
}

fn system_window_is_raised_inner(pid: i32, id: &str, control: &RequestControl) -> bool {
    let root = AXUIElement::application(pid);
    if !system_action_timeout(control, 0.1)
        .is_ok_and(|timeout| root.set_messaging_timeout(timeout).is_ok())
    {
        return false;
    }
    root.main_window()
        .ok()
        .is_some_and(|window| stable_element_id(pid, &window) == id)
}
