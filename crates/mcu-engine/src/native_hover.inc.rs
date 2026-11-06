#[derive(Clone)]
struct HoverWindow {
    id: u32,
    layer: i64,
    bounds: ElementFrame,
}

// A failed window-server query is different from an observed empty set.
fn hover_windows(pid: i32) -> Option<Vec<HoverWindow>> {
    let list = copy_window_info(
        kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements,
        kCGNullWindowID,
    )?;
    // SAFETY: the returned array contains retained property-list dictionaries for this snapshot.
    let descriptions: CFArray<CFDictionary<CFString, CFType>> = unsafe {
        CFArray::wrap_under_get_rule(list.as_concrete_TypeRef())
    };
    if descriptions.len() > 16_384 {
        return None;
    }
    // SAFETY: these are immortal CoreGraphics dictionary-key constants.
    let owner = unsafe { CFString::wrap_under_get_rule(kCGWindowOwnerPID) };
    let number = unsafe { CFString::wrap_under_get_rule(kCGWindowNumber) };
    let layer = unsafe { CFString::wrap_under_get_rule(kCGWindowLayer) };
    let bounds = unsafe { CFString::wrap_under_get_rule(kCGWindowBounds) };
    let mut windows = Vec::new();
    for row in descriptions.iter() {
        let owner_pid = dictionary_number(&row, &owner)?;
        if owner_pid != i64::from(pid) {
            continue;
        }
        if windows.len() >= 512 {
            return None;
        }
        let id = u32::try_from(dictionary_number(&row, &number)?).ok()?;
        let layer = dictionary_number(&row, &layer)?;
        let rect = row
            .find(&bounds)
            .and_then(|value| value.downcast::<CFDictionary>())
            .and_then(|value| CGRect::from_dict_representation(&value))?;
        windows.push(HoverWindow {
            id,
            layer,
            bounds: ElementFrame {
                x: rect.origin.x,
                y: rect.origin.y,
                width: rect.size.width,
                height: rect.size.height,
            },
        });
    }
    Some(windows)
}

fn hover_collect_text(
    element: &AXUIElement,
    pid: i32,
    depth: usize,
    remaining: &mut usize,
    budget: &mut NativeAxReadBudget,
    texts: &mut Vec<String>,
) {
    if depth >= 6 || *remaining == 0 || texts.len() >= 10 || budget.exhausted()
        || !context_owner(element, pid)
    {
        return;
    }
    *remaining -= 1;
    match command_menu_string(budget, element, "AXSubrole") {
        Ok(Some(role)) if role == kAXSecureTextFieldSubrole => return,
        Err(_) => return,
        _ => {}
    }
    for attribute in ["AXValue", "AXTitle", "AXDescription"] {
        if let Ok(Some(text)) = command_menu_string(budget, element, attribute) {
            let text: String = text.chars().take(500).collect();
            if !text.is_empty() && texts.len() < 10 {
                texts.push(text);
            }
        }
    }
    if let Ok(children) = command_menu_children(budget, element) {
        for child in children {
            hover_collect_text(&child, pid, depth + 1, remaining, budget, texts);
            if *remaining == 0 || texts.len() >= 10 || budget.exhausted() {
                break;
            }
        }
    }
}

fn hover_window_texts(pid: i32, windows: Vec<HoverWindow>) -> Option<Vec<Option<Vec<String>>>> {
    if windows.is_empty() {
        return Some(Vec::new());
    }
    if SYSTEM_AX_READS.fetch_update(Ordering::AcqRel, Ordering::Acquire, |active| {
        (active < SYSTEM_AX_READ_LIMIT).then_some(active + 1)
    }).is_err() {
        return None;
    }
    let permit = SystemReadPermit;
    let (sender, receiver) = std::sync::mpsc::sync_channel(1);
    let spawned = std::thread::Builder::new().name("mcu-hover-windows".into()).spawn(move || {
        let _permit = permit;
        let root = AXUIElement::application(pid);
        let mut budget = NativeAxReadBudget::successor(Instant::now() + Duration::from_millis(400));
        budget.per_read = Duration::from_millis(100);
        let children = command_menu_children(&mut budget, &root).unwrap_or_default();
        let mut results = Vec::new();
        for window in windows {
            let mut texts = Vec::new();
            for child in children.iter().take(400) {
                let Some(frame) = frame_budgeted(child, &mut budget) else { continue };
                if (frame.x - window.bounds.x).abs() < 3.0 && (frame.y - window.bounds.y).abs() < 3.0 {
                    let mut remaining = 50;
                    hover_collect_text(child, pid, 0, &mut remaining, &mut budget, &mut texts);
                    break;
                }
            }
            if texts.is_empty() && !budget.exhausted() {
                // A help-tag window need not be among AXApplication children. Hit-test the
                // target app at this observed window, and accept only that PID's elements.
                let _ = root.set_messaging_timeout(0.1);
                let mut raw: AXUIElementRef = std::ptr::null_mut();
                let code = unsafe {
                    AXUIElementCopyElementAtPosition(
                        root.as_concrete_TypeRef(),
                        (window.bounds.x + window.bounds.width / 2.0) as f32,
                        (window.bounds.y + window.bounds.height / 2.0) as f32,
                        &raw mut raw,
                    )
                };
                let _ = root.set_messaging_timeout(0.0);
                if code == 0 && !raw.is_null() {
                    let hit = unsafe { AXUIElement::wrap_under_create_rule(raw) };
                    let role = command_menu_role(&mut budget, &hit).ok();
                    let frame = frame_budgeted(&hit, &mut budget);
                    let belongs_to_popup = frame.is_some_and(|frame| {
                        frame.x >= window.bounds.x - 3.0
                            && frame.y >= window.bounds.y - 3.0
                            && frame.x + frame.width <= window.bounds.x + window.bounds.width + 3.0
                            && frame.y + frame.height <= window.bounds.y + window.bounds.height + 3.0
                    });
                    if belongs_to_popup && matches!(role.as_deref(), Some("AXHelpTag" | "AXStaticText" | "AXText")) {
                        let mut remaining = 50;
                        hover_collect_text(&hit, pid, 0, &mut remaining, &mut budget, &mut texts);
                    }
                }
            }
            results.push((!texts.is_empty()).then_some(texts));
        }
        let _ = sender.send(results);
    });
    if spawned.is_err() { return None; }
    receiver.recv_timeout(Duration::from_millis(500)).ok()
}

fn hover_report(
    prepared: &PreparedPointerTarget,
    before: Option<Vec<HoverWindow>>,
    coordinate: bool,
    held_ms: u64,
    checkpoint: &mut impl FnMut() -> Result<(), EngineError>,
) -> Result<serde_json::Value, EngineError> {
    let after = hover_windows(prepared.app.pid);
    let appeared = before.zip(after).map(|(before, after)| {
        let ids: HashSet<u32> = before.into_iter().map(|window| window.id).collect();
        after.into_iter().filter(|window| !ids.contains(&window.id)).collect::<Vec<_>>()
    });
    let mut report = serde_json::json!({
        "point": {"x":prepared.point.x,"y":prepared.point.y},
        "windowId": prepared.window_id,
        "heldMs": held_ms,
        "route": if matches!(prepared.plan.selected, PointerRoute::ForegroundSession) { "lease_pointer" } else { "per_process" },
        "confirmation": if matches!(prepared.plan.selected, PointerRoute::ForegroundSession) { "lease" } else { "unverified" },
        "appeared": null,
        "appearanceStatus": if appeared.is_some() { "observed" } else { "unavailable" },
    });
    if let Some(help) = bounded_hover_help(prepared, coordinate) {
        report["help"] = serde_json::json!(help);
    }
    dispatched_pointer_checkpoint(prepared.app.pid, checkpoint)?;
    if let Some(windows) = appeared {
        let truncated = windows.len() > 16;
        let windows: Vec<_> = windows.into_iter().take(16).collect();
        let texts = hover_window_texts(prepared.app.pid, windows.clone());
        let rows = windows.into_iter().enumerate().map(|(index, window)| {
            let mut row = serde_json::json!({"windowId":window.id,"layer":window.layer,"bounds":precise_frame_json(window.bounds)});
            if let Some(Some(text)) = texts.as_ref().and_then(|items| items.get(index)) {
                row["text"] = serde_json::json!(text);
            }
            row
        }).collect::<Vec<_>>();
        report["appeared"] = serde_json::json!(rows);
        if truncated { report["appearedTruncated"] = serde_json::json!(true); }
    }
    dispatched_pointer_checkpoint(prepared.app.pid, checkpoint)?;
    Ok(report)
}

    pub fn move_pointer(
        state: &StoredObservation,
        options: &MovePointerOptions,
        previous_pointer: Option<CGPoint>,
        expect_pointer: impl Fn(CGPoint),
        consume: impl FnOnce() -> Result<(), EngineError>,
        mut checkpoint: impl FnMut() -> Result<(), EngineError>,
    ) -> Result<ActionResult, EngineError> {
        if options.duration_ms > 10_000 {
            return Err(EngineError::InvalidInput(
                "duration_ms exceeds 10000".to_string(),
            ));
        }
        let foreground = matches!(options.delivery, KeyDelivery::ForegroundLease);
        let mut prepared = prepare_pointer_target(
            state,
            &options.element_id,
            options.pointer_route,
            options.delivery,
        )?;
        if !foreground
            && matches!(options.pointer_route, PointerRouteRequest::Auto)
            && matches!(prepared.plan.app_kind, PointerAppKind::Appkit)
        {
            return Err(appkit_hover_refusal(&prepared, state.coordinate_target.is_some()));
        }
        // Without a lease nothing brings the window forward, so there is nothing to hover. A lease
        // switches to the window's Space first, and refresh_foreground_target requires the window
        // on screen before any event exists. CoreGraphics omits a window on another Space until then.
        if !foreground {
            pointer_window_bounds(prepared.app.pid,prepared.window_id,true).map_err(|_|EngineError::Remote{code:"hover_window_not_visible".into(),message:"Hover needs an on-screen non-minimized window".into(),outcome:mcu_protocol::Outcome::Refused})?;
        }
        let source = CGEventSource::new(CGEventSourceStateID::Private)
            .map_err(|()| EngineError::EventCreation)?;
        let mut event = (!foreground)
            .then(|| prepare_move_event(source.clone(), &prepared))
            .transpose()?;
        let focus_events = prepared
            .synthetic_focus
            .then(|| {
                synthetic_focus_events(
                    CGEventSource::new(CGEventSourceStateID::Private)
                        .map_err(|()| EngineError::EventCreation)?,
                    prepared.app.pid,
                )
            })
            .transpose()?;
        consume()?;
        revalidate_coordinate_target(state, &prepared)?;
        if foreground {
            refresh_foreground_target(&mut prepared)
                .map_err(|error| EngineError::ForegroundPointerPreparation(error.to_string()))?;
            event = Some(prepare_move_event(source, &prepared).map_err(|error| {
                EngineError::ForegroundPointerPreparation(error.to_string())
            })?);
        }
        let hover_before = hover_windows(prepared.app.pid);
        let mut cursor = previous_pointer
            .map(|previous| PointerCursorLease::new(previous, expect_pointer));
        let cursor_started = cursor.as_ref().map(|_| Instant::now());
        if let Some(cursor) = cursor.as_mut() {
            cursor.move_to(prepared.point)?;
        }
        let mut synthetic_focus = if let Some((focus_on, focus_off)) = focus_events {
            focus_on.post_to_pid(prepared.app.pid);
            let release = SyntheticFocusRelease::new(focus_off, prepared.app.pid);
            std::thread::sleep(Duration::from_millis(40));
            dispatched_pointer_checkpoint(prepared.app.pid, &mut checkpoint)?;
            Some(release)
        } else {
            None
        };
        let hover_started = cursor_started.unwrap_or_else(Instant::now);
        post_pointer_event(
            &event.expect("pointer event prepared before dispatch"),
            prepared.app.pid,
            prepared.plan.selected,
        );
        dispatched_pointer_checkpoint(prepared.app.pid, &mut checkpoint)?;
        if options.duration_ms > 0 {
            hold_pointer(prepared.app.pid, options.duration_ms, &mut checkpoint)?;
        }
        let held_ms = hover_started.elapsed().as_millis().min(u128::from(u64::MAX)) as u64;
        let hover = hover_report(&prepared, hover_before, state.coordinate_target.is_some(), held_ms, &mut checkpoint)?;
        if let Some(synthetic_focus) = synthetic_focus.as_mut() {
            synthetic_focus.release();
        }
        let previous_pointer = cursor.as_ref().map(|cursor| cursor.previous);
        let pointer_restored = cursor.map(PointerCursorLease::finish);
        let mut result = action_result(
            prepared.app.clone(),
            &prepared.element_id,
            "CGEventPointerMove",
            prepared.started,
        );
        result.pointer_route = Some(pointer_route_result(
            &prepared,
            false,
            None,
            previous_pointer,
            pointer_restored,
        ));
        result.hover = Some(hover);
        Ok(result)
    }
