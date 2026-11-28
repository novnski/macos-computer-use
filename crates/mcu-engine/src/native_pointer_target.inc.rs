fn read_hover_help(target: PassiveTypeElement, pid: i32) -> Option<String> {
    let mut candidate = Some(target.0);
    let mut budget = NativeAxReadBudget::successor(Instant::now() + Duration::from_millis(400));
    budget.per_read = Duration::from_millis(100);
    for _ in 0..3 {
        let Some(element) = candidate else { break };
        if !context_owner(&element, pid) { break; }
        match command_menu_string(&mut budget, &element, "AXSubrole") {
            Ok(Some(role)) if role == kAXSecureTextFieldSubrole => break,
            Err(_) => break,
            _ => {}
        }
        if let Ok(Some(value)) = command_menu_string(&mut budget, &element, "AXHelp") {
            let value: String = value.chars().take(500).collect();
            if !value.is_empty() { return Some(value); }
        }
        candidate = budget.read(&element, || element.parent());
    }
    None
}

fn bounded_hover_help(prepared: &PreparedPointerTarget, coordinate: bool) -> Option<String> {
    // The permit bounds advisory AX timeouts; this read-only worker cannot dispatch input.
    if SYSTEM_AX_READS.try_update(Ordering::AcqRel, Ordering::Acquire, |active| {
        (active < SYSTEM_AX_READ_LIMIT).then_some(active + 1)
    }).is_err() {
        return None;
    }
    let permit = SystemReadPermit;
    let target = PassiveTypeElement(prepared.element.clone());
    let pid = prepared.app.pid;
    let ax_point = CGPoint::new(
        prepared.window_frame.x + prepared.point.x - prepared.window_bounds.origin.x,
        prepared.window_frame.y + prepared.point.y - prepared.window_bounds.origin.y,
    );
    let (sender, receiver) = std::sync::mpsc::sync_channel(1);
    let spawned = std::thread::Builder::new().name("mcu-hover-help".into()).spawn(move || {
        let _permit = permit;
        let target = if coordinate {
            let root = AXUIElement::application(pid);
            let _ = root.set_messaging_timeout(0.1);
            let mut raw: AXUIElementRef = std::ptr::null_mut();
            let code = unsafe {
                AXUIElementCopyElementAtPosition(
                    root.as_concrete_TypeRef(), ax_point.x as f32, ax_point.y as f32, &raw mut raw,
                )
            };
            let _ = root.set_messaging_timeout(0.0);
            if code == 0 && !raw.is_null() {
                let hit = unsafe { AXUIElement::wrap_under_create_rule(raw) };
                context_owner(&hit, pid).then_some(PassiveTypeElement(hit))
            } else { None }
        } else {
            Some(target)
        };
        let _ = sender.send(target.and_then(|element| read_hover_help(element, pid)));
    });
    if spawned.is_err() { return None; }
    receiver.recv_timeout(Duration::from_millis(500)).ok().flatten()
}

fn appkit_hover_refusal(prepared: &PreparedPointerTarget, coordinate: bool) -> EngineError {
    let help = bounded_hover_help(prepared, coordinate);
    let mut details = serde_json::json!({"appKind":"appkit", "outcome":"refused", "replay":false});
    if let Some(help) = help { details["help"] = serde_json::json!(help); }
    EngineError::Structured {
        code: "hover_requires_foreground".into(),
        message: "AppKit hover requires the real pointer; no event was sent. Use an authorized foreground lease.".into(),
        details,
    }
}

fn prepare_pointer_target(
    state: &StoredObservation,
    element_id: &str,
    requested: PointerRouteRequest,
    delivery: KeyDelivery,
) -> Result<PreparedPointerTarget, EngineError> {
    state.require_coordinate_authority()?;
    POINTER_REFUSAL_GATE.with(|gate| gate.set(None));
    if let Some(authority) = state.coordinate_target.as_ref() {
        return prepare_coordinate_pointer(state, authority, element_id, requested, delivery);
    }
    let started = Instant::now();
    let target = validated_target(state, element_id)?;
    let observed_frame = target
        .observed
        .frame
        .filter(|frame| frame.width > 0.0 && frame.height > 0.0)
        .ok_or(EngineError::PointerFrameUnavailable)?;
    let mut point = CGPoint::new(
        observed_frame.x + observed_frame.width / 2.0,
        observed_frame.y + observed_frame.height / 2.0,
    );
    if !point.x.is_finite() || !point.y.is_finite() {
        return Err(EngineError::PointerFrameUnavailable);
    }
    let window = if target.observed.role.as_deref() == Some("AXWindow") {
        target.element.clone()
    } else {
        target
            .element
            .window()
            .or_else(|_| target.element.top_level_ui_element())
            .map_err(|_| EngineError::PointerWindowUnavailable)?
    };
    let observed_window = pointer_observed_window(state, &window)?;
    let (window_frame, window_bounds) =
        pointer_validate_window(state, &window, observed_window, false)?;
    let window_id = observed_window.window_id;
    point = CGPoint::new(
        window_bounds.origin.x + point.x - window_frame.x,
        window_bounds.origin.y + point.y - window_frame.y,
    );
    if matches!(delivery, KeyDelivery::Background) && !window_bounds.contains(&point) {
        return Err(EngineError::PointerOutsideWindow);
    }
    protected_cover(&target.app, window_id, point.x, point.y)?;
    if set_window_location().is_none() {
        return Err(EngineError::WindowRoutingUnavailable);
    }
    let plan = pointer_plan(&target.app, requested, delivery)?;
    let synthetic_focus = matches!(delivery, KeyDelivery::Background)
        && super::app_activation::frontmost_pid() != Some(target.app.pid);
    Ok(PreparedPointerTarget {
        modifiers: pointer_modifier_flags(state, &target.app, delivery),
        app: target.app,
        element: target.element,
        window,
        element_id: element_id.to_string(),
        point,
        window_id,
        window_bounds,
        window_frame,
        plan,
        synthetic_focus,
        started,
    })
}
