fn prepare_coordinate_pointer(
    state: &StoredObservation,
    authority: &super::compatibility_input::CoordinateAuthority,
    element_id: &str,
    requested: PointerRouteRequest,
    delivery: KeyDelivery,
) -> Result<PreparedPointerTarget, EngineError> {
    state.require_coordinate_authority()?;
    if !permissions().accessibility {
        return Err(EngineError::AccessibilityNotAllowed);
    }
    let app = resolve_target(&AppTarget::Pid { pid: state.app.pid })?;
    if app.name != state.app.name || app.bundle_id != state.app.bundle_id {
        return Err(EngineError::ElementChanged);
    }
    let expected = &authority.window;
    let mut point = CGPoint::new(authority.point[0], authority.point[1]);
    if !point.x.is_finite()
        || !point.y.is_finite()
        || authority.require_visible && !expected.on_screen
    {
        return Err(EngineError::PointerOutsideWindow);
    }
    let root = AXUIElement::application(app.pid);
    root.set_messaging_timeout(0.5)
        .map_err(|_| EngineError::PointerWindowUnavailable)?;
    let windows = root
        .windows()
        .map_err(|_| EngineError::PointerWindowUnavailable)?;
    if windows.len() > 64 {
        return Err(EngineError::PointerWindowUnavailable);
    }
    let mut candidates = windows.iter().map(|window| window.clone()).collect::<Vec<_>>();
    let inventory_count = candidates.len();
    if candidates.is_empty() && !expected.on_screen && !authority.require_visible {
        // AXWindows can be empty in another Space. As in exact capture selection, only a
        // live focused/main window with the exact native number may enter this fallback.
        for result in [root.focused_window(), root.main_window()] {
            let window = match result {
                Ok(window) => window,
                Err(error) if is_absent_ax_attribute(&error) => continue,
                Err(_) => return Err(EngineError::PointerWindowUnavailable),
            };
            if !context_owner(&window, app.pid) {
                continue;
            }
            window.set_messaging_timeout(0.2).map_err(|_| EngineError::PointerWindowUnavailable)?;
            if topology_window_id(&window) == Some(expected.window_id)
                && !candidates.iter().any(|candidate| unsafe {
                    CFEqual(candidate.as_CFTypeRef(), window.as_CFTypeRef()) != 0
                })
            { candidates.push(window); }
        }
    }
    let mut matching = Vec::new();
    for window in &candidates {
        window
            .set_messaging_timeout(0.2)
            .map_err(|_| EngineError::PointerWindowUnavailable)?;
        let native_id = topology_window_id(window);
        if (inventory_count == 0 && native_id != Some(expected.window_id))
            || native_id.is_some_and(|id| id != expected.window_id)
        {
            continue;
        }
        let Ok((window_frame, window_bounds)) =
            pointer_validate_window(state, window, expected, authority.require_visible)
        else {
            continue;
        };
        matching.push((window.clone(), window_frame, window_bounds));
    }
    if matching.len() != 1 {
        let prior = POINTER_REFUSAL_GATE.with(|slot| slot.take()).unwrap_or_default();
        return Err(pointer_element_changed(format!(
            "gate=coordinate_window_match;inventory={inventory_count};candidates={};matches={};off_space={};detail={prior}",
            candidates.len(), matching.len(), !expected.on_screen
        )));
    }
    let (window, window_frame, window_bounds) = matching.remove(0);
    if authority.point_is_ax {
        point = CGPoint::new(
            window_bounds.origin.x + point.x - window_frame.x,
            window_bounds.origin.y + point.y - window_frame.y,
        );
    }
    if !window_bounds.contains(&point) {
        return Err(EngineError::PointerOutsideWindow);
    }
    let gate = modal_gate(app.pid);
    let frame = ElementFrame {
        x: window_bounds.origin.x,
        y: window_bounds.origin.y,
        width: window_bounds.size.width,
        height: window_bounds.size.height,
    };
    if !gate.is_empty() && gate.blocks_point((Some(expected.window_id), frame), point.x, point.y) {
        return Err(blocked_by_modal(&app));
    }
    protected_cover(&app, expected.window_id, point.x, point.y)?;
    // Background events name one window. The real cursor is hit-tested by the WindowServer.
    let (window_id, window_frame, window_bounds) = match delivery {
        KeyDelivery::Background => {
            pointer_sheet_route(app.pid, &window, expected.window_id, window_frame, window_bounds, point)?
                .unwrap_or((expected.window_id, window_frame, window_bounds))
        }
        KeyDelivery::ForegroundLease => (expected.window_id, window_frame, window_bounds),
    };

    if set_window_location().is_none() {
        return Err(EngineError::WindowRoutingUnavailable);
    }
    let plan = pointer_plan(&app, requested, delivery)?;
    let synthetic_focus = matches!(delivery, KeyDelivery::Background)
        && super::app_activation::frontmost_pid() != Some(app.pid);
    Ok(PreparedPointerTarget {
        modifiers: pointer_modifier_flags(state, &app, delivery),
        app,
        element: window.clone(),
        window,
        element_id: element_id.into(),
        point,
        window_id,
        window_bounds,
        window_frame,
        plan,
        synthetic_focus,
        started: Instant::now(),
    })
}

/// A sheet is its own CoreGraphics window attached over its parent, but not an AX window, and
/// AppKit drops a window-routed click on a parent that has an attached sheet. A point inside an
/// `AXSheet` child of the authorized window therefore goes to that sheet's own window, with the
/// sheet's frame and bounds (rust-native-input-failures.md, attached sheets). `None`: the point
/// is outside every readable sheet and keeps the parent's routing.
fn pointer_sheet_route(
    pid: i32,
    window: &AXUIElement,
    parent_id: u32,
    window_frame: ElementFrame,
    window_bounds: CGRect,
    point: CGPoint,
) -> Result<Option<(u32, ElementFrame, CGRect)>, EngineError> {
    const MAX_CHILDREN: usize = 64;
    let deadline = Instant::now() + Duration::from_millis(300);
    let Ok(children) = window.children() else {
        return Ok(None);
    };
    let dx = window_bounds.origin.x - window_frame.x;
    let dy = window_bounds.origin.y - window_frame.y;
    let mut sheet = None;
    for child in children.iter().take(MAX_CHILDREN) {
        if Instant::now() >= deadline || child.set_messaging_timeout(0.2).is_err() {
            break;
        }
        if child.role().ok().map(|role| role.to_string()).as_deref() != Some("AXSheet") {
            continue;
        }
        let Some(frame) = frame(&child) else { continue };
        let bounds = CGRect::new(
            &CGPoint::new(frame.x + dx, frame.y + dy),
            &CGSize::new(frame.width, frame.height),
        );
        if bounds.contains(&point) {
            if sheet.is_some() {
                return Err(EngineError::PointerWindowUnavailable);
            }
            sheet = Some((frame, bounds));
        }
    }
    let Some((sheet_frame, sheet_bounds)) = sheet else {
        return Ok(None);
    };
    let near = |left: f64, right: f64| (left - right).abs() <= 2.0;
    let mut rows = pointer_owned_window_rows(pid)?.into_iter().filter(|(id, rect)| {
        *id != parent_id
            && near(rect.origin.x, sheet_bounds.origin.x)
            && near(rect.origin.y, sheet_bounds.origin.y)
            && near(rect.size.width, sheet_bounds.size.width)
            && near(rect.size.height, sheet_bounds.size.height)
    });
    // A sheet AX reports without exactly one matching window (absent, ambiguous or still sliding
    // in) cannot be addressed, and its parent would drop the click: refuse with nothing sent.
    let (id, rect) = rows.next().ok_or(EngineError::PointerWindowUnavailable)?;
    if rows.next().is_some() {
        return Err(EngineError::PointerWindowUnavailable);
    }
    if !rect.contains(&point) {
        return Err(EngineError::PointerWindowUnavailable);
    }
    Ok(Some((id, sheet_frame, rect)))
}

/// On-screen layer-0 CoreGraphics windows owned by `pid`, as `pointer_window_bounds` reads them.
fn pointer_owned_window_rows(pid: i32) -> Result<Vec<(u32, CGRect)>, EngineError> {
    let options = kCGWindowListExcludeDesktopElements | kCGWindowListOptionOnScreenOnly;
    let list = create_window_list(options, kCGNullWindowID).ok_or(EngineError::WindowNotFound)?;
    let descriptions = create_description_from_array(list).ok_or(EngineError::WindowNotFound)?;
    if descriptions.len() > 4096 {
        return Err(EngineError::PointerWindowUnavailable);
    }
    let owner = unsafe { CFString::wrap_under_get_rule(kCGWindowOwnerPID) };
    let number = unsafe { CFString::wrap_under_get_rule(kCGWindowNumber) };
    let bounds = unsafe { CFString::wrap_under_get_rule(kCGWindowBounds) };
    let layer = unsafe { CFString::wrap_under_get_rule(kCGWindowLayer) };
    Ok(descriptions
        .iter()
        .filter(|row| {
            dictionary_number(row, &owner) == Some(i64::from(pid))
                && dictionary_number(row, &layer) == Some(0)
        })
        .filter_map(|row| {
            let id = u32::try_from(dictionary_number(&row, &number)?).ok()?;
            let rect = row
                .find(&bounds)
                .and_then(|value| value.downcast::<CFDictionary>())
                .and_then(|value| CGRect::from_dict_representation(&value))?;
            Some((id, rect))
        })
        .collect())
}

fn revalidate_coordinate_target(
    state: &StoredObservation,
    prepared: &PreparedPointerTarget,
) -> Result<(), EngineError> {
    if prepared.plan.gtk {
        gtk_guard_path(prepared.app.pid, prepared.window_id, &[prepared.point])
            .map_err(|error| EngineError::PhysicalInputInterrupted(error.code().into()))?;
    }
    if let Some(authority) = state.coordinate_target.as_ref() {
        let current = prepare_coordinate_pointer(
            state,
            authority,
            &prepared.element_id,
            prepared.plan.requested,
            match prepared.plan.selected {
                PointerRoute::ForegroundSession => KeyDelivery::ForegroundLease,
                _ => KeyDelivery::Background,
            },
        )
        .map_err(|error| EngineError::PhysicalInputInterrupted(error.code().into()))?;
        if current.window_id != prepared.window_id
            || current.point.x != prepared.point.x
            || current.point.y != prepared.point.y
            || !same_frame(Some(current.window_frame), Some(prepared.window_frame))
        {
            return Err(EngineError::PhysicalInputInterrupted(
                "coordinate_window_changed".into(),
            ));
        }
    }
    Ok(())
}
