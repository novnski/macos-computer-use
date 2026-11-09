fn system_settable(
    element: &AXUIElement,
    name: &'static str,
    budget: &mut NativeAxReadBudget,
) -> bool {
    budget
        .read(element, || {
            element.is_settable(&AXAttribute::<CFType>::new(&CFString::from_static_string(
                name,
            )))
        })
        .unwrap_or(false)
}

fn system_close_button(window: &AXUIElement) -> Option<AXUIElement> {
    let attribute = AXAttribute::<CFType>::new(&CFString::from_static_string("AXCloseButton"));
    let button = window
        .attribute(&attribute)
        .ok()?
        .downcast::<AXUIElement>()?;
    button.set_messaging_timeout(0.15).ok()?;
    let enabled = button
        .attribute(&AXAttribute::<CFType>::new(&CFString::from_static_string(
            "AXEnabled",
        )))
        .ok()?
        .downcast::<CFBoolean>()?;
    if !bool::from(enabled)
        || !button
            .action_names()
            .ok()?
            .iter()
            .any(|action| action.to_string() == "AXPress")
    {
        return None;
    }
    Some(button)
}

fn system_window_id(action: &SystemAction) -> Option<&str> {
    match action {
        SystemAction::Raise { window_id }
        | SystemAction::Move { window_id, .. }
        | SystemAction::Resize { window_id, .. }
        | SystemAction::Minimize { window_id }
        | SystemAction::Unminimize { window_id }
        | SystemAction::Close { window_id }
        | SystemAction::Fullscreen { window_id, .. }
        | SystemAction::SetFrame { window_id, .. }
        | SystemAction::MoveToDisplay { window_id, .. }
        | SystemAction::MoveToAgentDisplay { window_id } => Some(window_id),
        _ => None,
    }
}

// Keep the native unsupported-action wire contract and tag the exact window predicate.
fn system_window_state_refusal(reason: &'static str) -> EngineError {
    EngineError::Structured {
        code: "unsupported_action".into(),
        message: format!("the observed element does not currently expose {reason}; nothing was sent"),
        details: json!({"windowRefusal":reason}),
    }
}

fn system_window_request(
    row: &SystemWindow,
    action: &SystemAction,
    displays: &[SystemDisplay],
) -> Result<WindowBounds, EngineError> {
    if matches!(action, SystemAction::MoveToAgentDisplay { .. }) {
        return Err(EngineError::InvalidInput(
            "agent display selection must be resolved before dispatch".into(),
        ));
    }
    let mut requested = row.bounds;
    let geometry = matches!(
        action,
        SystemAction::Move { .. }
            | SystemAction::Resize { .. }
            | SystemAction::SetFrame { .. }
            | SystemAction::MoveToDisplay { .. }
    );
    if row.minimized == Some(true)
        && !matches!(
            action,
            SystemAction::Minimize { .. }
                | SystemAction::Unminimize { .. }
                | SystemAction::Close { .. }
        )
    {
        return Err(system_window_state_refusal("window_minimized"));
    }
    if geometry && row.full_screen == Some(true) {
        return Err(system_window_state_refusal("window_full_screen"));
    }
    match action {
        SystemAction::Raise { .. } if !row.raisable => {
            return Err(EngineError::ActionUnsupported("AXRaise".into()));
        }
        SystemAction::Minimize { .. } | SystemAction::Unminimize { .. } if !row.minimizable => {
            return Err(EngineError::ActionUnsupported(
                "minimize_unsupported".into(),
            ));
        }
        SystemAction::Close { .. } if !row.closable => {
            return Err(EngineError::ActionUnsupported("close_unavailable".into()));
        }
        SystemAction::Fullscreen {
            enabled,
            allow_space_switch,
            ..
        } => {
            if !row.full_screen_supported {
                return Err(system_window_state_refusal("full_screen_unsupported"));
            }
            if row.full_screen != Some(*enabled) && !allow_space_switch {
                return Err(system_window_state_refusal("space_switch_not_allowed"));
            }
        }
        SystemAction::Move { x, y, .. } => {
            requested.x = *x;
            requested.y = *y;
        }
        SystemAction::Resize { width, height, .. } => {
            requested.width = *width;
            requested.height = *height;
        }
        SystemAction::SetFrame {
            x,
            y,
            width,
            height,
            ..
        } => {
            if x.is_none() && y.is_none() && width.is_none() && height.is_none() {
                return Err(EngineError::InvalidInput(
                    "set_frame requires at least one coordinate or dimension".into(),
                ));
            }
            requested.x = x.unwrap_or(requested.x);
            requested.y = y.unwrap_or(requested.y);
            requested.width = width.unwrap_or(requested.width);
            requested.height = height.unwrap_or(requested.height);
        }
        SystemAction::MoveToDisplay { display_id, .. } => {
            requested = system_display_placement(row, *display_id, displays)?.frame;
        }

        _ => {}
    }
    if geometry {
        if !system_finite(requested) || requested.width < 1.0 || requested.height < 1.0 {
            return Err(EngineError::InvalidInput(
                "frame_offscreen_or_invalid".into(),
            ));
        }
        if !displays.iter().any(|display| {
            let rect = display.bounds;
            (requested.x + requested.width).min(rect.x + rect.width) - requested.x.max(rect.x)
                >= requested.width.min(100.0)
                && (requested.y + requested.height).min(rect.y + rect.height)
                    - requested.y.max(rect.y)
                    >= requested.height.min(20.0)
        }) {
            return Err(EngineError::Structured {
                code: "invalid_input".into(),
                message: "frame_offscreen_or_invalid; nothing was sent".into(),
                details: json!({"windowRefusal":"frame_offscreen"}),
            });
        }
        if ((requested.x - row.bounds.x).abs() > 0.5 || (requested.y - row.bounds.y).abs() > 0.5)
            && !row.movable
        {
            return Err(EngineError::ActionUnsupported("AXPosition".into()));
        }
        if ((requested.width - row.bounds.width).abs() > 0.5
            || (requested.height - row.bounds.height).abs() > 0.5)
            && !row.resizable
        {
            return Err(EngineError::Structured {
                code: "unsupported_action".into(),
                message: EngineError::ActionUnsupported("AXSize".into()).to_string(),
                details: json!({"windowCapability":"resize","windowId":row.id}),
            });
        }
    }
    Ok(requested)
}

fn system_overlap(a: WindowBounds, b: WindowBounds) -> f64 {
    ((a.x + a.width).min(b.x + b.width) - a.x.max(b.x)).max(0.0)
        * ((a.y + a.height).min(b.y + b.height) - a.y.max(b.y)).max(0.0)
}

fn system_set_bool(
    element: &AXUIElement,
    name: &'static str,
    enabled: bool,
) -> Result<(), accessibility::Error> {
    element.set_attribute(
        &AXAttribute::<CFType>::new(&CFString::from_static_string(name)),
        CFBoolean::from(enabled).as_CFType(),
    )
}

fn system_dispatch_window(
    element: &AXUIElement,
    before: &SystemWindow,
    requested: WindowBounds,
    action: &SystemAction,
    checkpoint: &impl Fn() -> Result<(), EngineError>,
) -> Result<(), EngineError> {
    if matches!(action, SystemAction::Minimize { .. }) && before.minimized == Some(true)
        || matches!(action, SystemAction::Unminimize { .. }) && before.minimized == Some(false)
        || matches!(action,SystemAction::Fullscreen{enabled,..} if before.full_screen==Some(*enabled))
    {
        return Ok(());
    }
    let unknown = |_: accessibility::Error| {
        EngineError::SystemOutcomeUnknown("window_dispatch_failed".into())
    };
    match action {
        SystemAction::Raise { .. } => element
            .perform_action(&CFString::from_static_string("AXRaise"))
            .map_err(unknown),
        SystemAction::Minimize { .. } | SystemAction::Unminimize { .. } => system_set_bool(
            element,
            "AXMinimized",
            matches!(action, SystemAction::Minimize { .. }),
        )
        .map_err(unknown),
        SystemAction::Fullscreen { enabled, .. } => {
            system_set_bool(element, "AXFullScreen", *enabled).map_err(unknown)
        }
        SystemAction::Close { .. } => system_close_button(element)
            .ok_or_else(|| EngineError::SystemOutcomeUnknown("close_button_changed".into()))?
            .perform_action(&CFString::from_static_string("AXPress"))
            .map_err(unknown),
        _ => {
            if (requested.width - before.bounds.width).abs() > 0.5
                || (requested.height - before.bounds.height).abs() > 0.5
            {
                let size = CGSize::new(requested.width, requested.height);
                system_set_geometry(
                    element,
                    kAXSizeAttribute,
                    kAXValueTypeCGSize,
                    (&raw const size).cast(),
                )
                .map_err(unknown)?;
                checkpoint()
                    .map_err(|error| EngineError::SystemOutcomeUnknown(error.code().into()))?;
            }
            if (requested.x - before.bounds.x).abs() > 0.5
                || (requested.y - before.bounds.y).abs() > 0.5
            {
                let point = CGPoint::new(requested.x, requested.y);
                system_set_geometry(
                    element,
                    kAXPositionAttribute,
                    kAXValueTypeCGPoint,
                    (&raw const point).cast(),
                )
                .map_err(unknown)?;
                let size_changed = (requested.width - before.bounds.width).abs() > 0.5
                    || (requested.height - before.bounds.height).abs() > 0.5;
                if size_changed
                    && frame(element).is_some_and(|actual| {
                        (actual.width - requested.width).abs() > 1.0
                            || (actual.height - requested.height).abs() > 1.0
                    })
                {
                    checkpoint()
                        .map_err(|error| EngineError::SystemOutcomeUnknown(error.code().into()))?;
                    let size = CGSize::new(requested.width, requested.height);
                    system_set_geometry(
                        element,
                        kAXSizeAttribute,
                        kAXValueTypeCGSize,
                        (&raw const size).cast(),
                    )
                    .map_err(unknown)?;
                }
            }
            Ok(())
        }
    }
}

fn system_confirm_window(
    before: &SystemWindow,
    requested: WindowBounds,
    action: &SystemAction,
    rows: &[SystemWindow],
    truncated: bool,
    control: &RequestControl,
    pid: i32,
) -> bool {
    if truncated {
        return false;
    }
    let current = rows
        .iter()
        .find(|row| row.id == before.id && row.window_id == before.window_id);
    if matches!(action, SystemAction::Close { .. }) {
        return current.is_none();
    }
    current.is_some_and(|row| {
        row.title == before.title
            && row.actionable
            && match action {
                SystemAction::Raise { .. } => system_window_is_raised(pid, &row.id, control),
                SystemAction::Minimize { .. } => row.minimized == Some(true),
                SystemAction::Unminimize { .. } => row.minimized == Some(false),
                SystemAction::Fullscreen { enabled, .. } => row.full_screen == Some(*enabled),
                _ => system_bounds_equal(row.bounds, requested),
            }
    })
}
