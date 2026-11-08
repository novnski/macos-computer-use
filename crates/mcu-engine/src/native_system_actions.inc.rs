fn system_window_target(
    authority: &SystemAuthority,
    id: &str,
    control: &RequestControl,
    native: &NSRunningApplication,
) -> Result<(SystemWindow, AXUIElement), EngineError> {
    let identity = authority
        .identity
        .as_ref()
        .ok_or(EngineError::StaleObservation)?;
    system_revalidate_handle(identity, native)?;
    let expected = authority
        .snapshot
        .windows
        .iter()
        .find(|window| window.id == id)
        .ok_or(EngineError::ElementNotObserved)?;
    if expected.protected {
        return Err(EngineError::ProtectedTarget("system_dialog".into()));
    }
    if !expected.actionable {
        return Err(EngineError::ElementNotObserved);
    }
    let (rows, elements, truncated) = system_windows(identity.app.pid, control)?;
    if truncated {
        return Err(EngineError::ElementChanged);
    }
    let index = rows
        .iter()
        .position(|row| row.id == id)
        .ok_or(EngineError::ElementChanged)?;
    let current = &rows[index];
    if !current.actionable
        || current.window_id != expected.window_id
        || current.title != expected.title
        || current.title_fingerprint != expected.title_fingerprint
        || !system_bounds_equal(current.bounds, expected.bounds)
        || current.movable != expected.movable
        || current.resizable != expected.resizable
        || current.raisable != expected.raisable
        || current.minimized != expected.minimized
        || current.minimizable != expected.minimizable
        || current.full_screen != expected.full_screen
        || current.full_screen_supported != expected.full_screen_supported
        || current.closable != expected.closable
    {
        return Err(EngineError::ElementChanged);
    }
    Ok((current.clone(), elements[index].clone()))
}

pub(super) fn system_action(
    authority: &SystemAuthority,
    action: &SystemAction,
    control: &RequestControl,
    consume: impl FnOnce(bool) -> Result<(), EngineError>,
    checkpoint: impl Fn() -> Result<(), EngineError>,
    launched: impl Fn(&RunningApplication),
) -> Result<SystemActionResult, EngineError> {
    let started = Instant::now();
    let front_before = super::focus::frontmost_pid();
    control.check_before_dispatch()?;
    if authority.snapshot.displays != system_displays()? {
        return Err(EngineError::ElementChanged);
    }
    let mut identity = authority.identity.clone();
    // Resolve once while authority is still unconsumed. Keep this exact native process object
    // through dispatch and confirmation; later inventory omissions cannot replace or erase it.
    let (mut app, mut native) = match identity.as_ref() {
        Some(expected) => {
            let (app, native) = system_validated_handle(expected)?;
            (Some(app), Some(native))
        }
        None => (None, None),
    };
    let mut window = None;
    let mut frame_restored = None;
    let mut app_window_order = None;
    let mut front_within_app = None;
    let mut became_main = None;
    let mut gtk_focused = None;
    let mut sheet_presented = None;
    let prepared = match action {
        SystemAction::Start => {
            let launch = authority
                .launch
                .as_ref()
                .ok_or(EngineError::StaleObservation)?;
            if system_launch_identity(&launch.path)? != *launch
                || system_running_bundle(&launch.bundle_id).is_some()
            {
                return Err(EngineError::ElementChanged);
            }
            system_allowed(
                authority
                    .snapshot
                    .app
                    .as_ref()
                    .ok_or(EngineError::StaleObservation)?,
            )?;
            None
        }
        SystemAction::Activate | SystemAction::Quit => {
            if app.is_none() {
                return Err(EngineError::StaleObservation);
            }
            None
        }
        action if system_window_id(action).is_some() => {
            let (row, element) = system_window_target(
                authority,
                system_window_id(action).ok_or(EngineError::ElementNotObserved)?,
                control,
                native.as_deref().ok_or(EngineError::StaleObservation)?,
            )?;
            let placement =
                match action {
                    SystemAction::MoveToDisplay { display_id, .. } => Some(
                        system_display_placement(&row, *display_id, &authority.snapshot.displays)?,
                    ),
                    _ => None,
                };
            let requested = if let Some(placement) = placement {
                system_window_request(
                    &row,
                    &SystemAction::SetFrame {
                        window_id: row.id.clone(),
                        x: Some(placement.frame.x),
                        y: Some(placement.frame.y),
                        width: Some(placement.frame.width),
                        height: Some(placement.frame.height),
                    },
                    &authority.snapshot.displays,
                )?
            } else {
                system_window_request(&row, action, &authority.snapshot.displays)?
            };
            element
                .set_messaging_timeout(system_action_timeout(control, 0.5)?)
                .map_err(|_| EngineError::ActionPreparation("window_timeout_setup".to_string()))?;
            Some((row, element, requested, placement))
        }
        _ => {
            return Err(EngineError::InvalidInput(
                "unsupported system action".into(),
            ));
        }
    };
    let before_window = prepared.as_ref().map(|(row, _, _, _)| row.clone());
    let requested_frame = if matches!(
        action,
        SystemAction::Move { .. }
            | SystemAction::Resize { .. }
            | SystemAction::SetFrame { .. }
            | SystemAction::MoveToDisplay { .. }
    ) {
        prepared.as_ref().map(|(_, _, frame, _)| *frame)
    } else {
        None
    };
    let placement = prepared
        .as_ref()
        .and_then(|(_, _, _, placement)| *placement);
    let dispatched = before_window.as_ref().is_none_or(|before| match action {
        SystemAction::Minimize { .. } => before.minimized != Some(true),
        SystemAction::Unminimize { .. } => before.minimized != Some(false),
        SystemAction::Fullscreen { enabled, .. } => before.full_screen != Some(*enabled),
        SystemAction::Move { .. }
        | SystemAction::Resize { .. }
        | SystemAction::SetFrame { .. }
        | SystemAction::MoveToDisplay { .. } => requested_frame.is_some_and(|frame| {
            (frame.x - before.bounds.x).abs() > 0.5
                || (frame.y - before.bounds.y).abs() > 0.5
                || (frame.width - before.bounds.width).abs() > 0.5
                || (frame.height - before.bounds.height).abs() > 0.5
        }),
        _ => true,
    });
    consume(dispatched)?;
    // Close the token-consumption race. No second action is sent after a failed recheck.
    let unknown = |error: EngineError| EngineError::SystemOutcomeUnknown(error.code().to_string());
    checkpoint().map_err(unknown)?;
    if authority.snapshot.displays != system_displays().map_err(unknown)? {
        return Err(EngineError::SystemOutcomeUnknown(
            "topology_changed".to_string(),
        ));
    }
    if let Some(identity) = authority.identity.as_ref() {
        system_revalidate_handle(
            identity,
            native.as_deref().ok_or(EngineError::StaleObservation)?,
        )
        .map_err(unknown)?;
    }
    let confirmed = match action {
        SystemAction::Start => {
            let launch = authority
                .launch
                .as_ref()
                .ok_or(EngineError::StaleObservation)?;
            if system_launch_identity(&launch.path).map_err(unknown)? != *launch
                || system_running_bundle(&launch.bundle_id).is_some()
            {
                return Err(EngineError::SystemOutcomeUnknown(
                    "launch_target_changed".to_string(),
                ));
            }
            let (started_identity, started_native) =
                system_start(launch, control, &checkpoint, &launched)?;
            app = Some(started_identity.app.clone());
            identity = Some(started_identity);
            native = Some(started_native);
            true
        }
        SystemAction::Activate | SystemAction::Quit => {
            let target = app.as_ref().ok_or(EngineError::StaleObservation)?;
            let native = native.as_deref().ok_or(EngineError::StaleObservation)?;
            system_revalidate_handle(
                identity.as_ref().ok_or(EngineError::StaleObservation)?,
                native,
            )
            .map_err(unknown)?;
            // Synchronous process revalidation can outlive the consumed-authority checkpoint.
            // Retain unknown semantics if cancellation or user authority changed before dispatch.
            checkpoint().map_err(unknown)?;
            if matches!(action, SystemAction::Quit) {
                native.terminate();
            } else {
                native.activateWithOptions(NSApplicationActivationOptions::empty());
            }
            let deadline = Instant::now() + Duration::from_secs(2);
            let mut stable_since = None;
            let confirmed = loop {
                checkpoint().map_err(unknown)?;
                let done = if matches!(action, SystemAction::Quit) {
                    if native.isTerminated() || process_missing(target.pid) {
                        true
                    } else {
                        system_revalidate_handle(
                            identity.as_ref().ok_or(EngineError::StaleObservation)?,
                            native,
                        )
                        .map_err(unknown)?;
                        false
                    }
                } else {
                    system_revalidate_handle(
                        identity.as_ref().ok_or(EngineError::StaleObservation)?,
                        native,
                    )
                    .map_err(unknown)?;
                    system_front_confirmed(target.pid, control)
                };
                if done {
                    let since = stable_since.get_or_insert_with(Instant::now);
                    if since.elapsed() >= Duration::from_millis(150) {
                        break true;
                    }
                } else {
                    stable_since = None;
                }
                if Instant::now() >= deadline {
                    break false;
                }
                std::thread::sleep(Duration::from_millis(20));
            };
            // Activation alone left the app frontmost with its windows still under another app's
            // (macOS 27). Once it is confirmed frontmost, the app handles AXRaise as the active app
            // and brings its main (else focused) window forward, as the foreground lease does.
            if confirmed && matches!(action, SystemAction::Activate) {
                let root = AXUIElement::application(target.pid);
                let _ = root.set_messaging_timeout(0.5);
                if let Ok(window) = root.main_window().or_else(|_| root.focused_window()) {
                    let _ = window.perform_action(&CFString::from_static_string("AXRaise"));
                }
            }
            confirmed
        }
        _ => {
            let (before, _, requested, _) = prepared.ok_or(EngineError::StaleObservation)?;
            let (_, element) = system_window_target(
                authority,
                &before.id,
                control,
                native.as_deref().ok_or(EngineError::StaleObservation)?,
            )
            .map_err(unknown)?;
            element
                .set_messaging_timeout(system_action_timeout(control, 0.5).map_err(unknown)?)
                .map_err(|_| {
                    EngineError::SystemOutcomeUnknown("window_timeout_setup".to_string())
                })?;
            checkpoint().map_err(unknown)?;
            if matches!(action, SystemAction::Fullscreen { enabled: true, .. })
                && before.full_screen != Some(true)
            {
                remember_fullscreen_frame(
                    authority
                        .identity
                        .as_ref()
                        .ok_or(EngineError::StaleObservation)?,
                    &before,
                    &authority.snapshot.displays,
                );
            }
            system_dispatch_window(&element, &before, requested, action, &checkpoint)?;
            let target = authority
                .identity
                .as_ref()
                .ok_or(EngineError::StaleObservation)?;
            let deadline = Instant::now()
                + if matches!(action, SystemAction::Fullscreen { .. }) {
                    Duration::from_secs(6)
                } else {
                    Duration::from_secs(3)
                };
            let mut stable = None;
            let confirmed = loop {
                checkpoint().map_err(unknown)?;
                if matches!(action, SystemAction::Close { .. })
                    && (native
                        .as_deref()
                        .is_some_and(NSRunningApplication::isTerminated)
                        || process_missing(target.app.pid))
                {
                    window = None;
                    break true;
                }
                let (rows, _, truncated) =
                    system_windows(target.app.pid, control).map_err(unknown)?;
                let done = system_confirm_window(
                    &before,
                    requested,
                    action,
                    &rows,
                    truncated,
                    control,
                    target.app.pid,
                );
                window = rows
                    .into_iter()
                    .find(|row| row.id == before.id && row.window_id == before.window_id);
                if done {
                    let since = stable.get_or_insert_with(Instant::now);
                    if since.elapsed() >= Duration::from_millis(150) {
                        break true;
                    }
                } else {
                    stable = None;
                }
                if Instant::now() >= deadline {
                    break false;
                }
                std::thread::sleep(Duration::from_millis(30));
            };
            if confirmed
                && matches!(action, SystemAction::Fullscreen { enabled: false, .. })
                && before.full_screen == Some(true)
            {
                frame_restored = restore_fullscreen_frame(
                    target,
                    &before,
                    window.as_ref(),
                    &authority.snapshot.displays,
                    control,
                    &checkpoint,
                )
                .map_err(unknown)?;
                if frame_restored == Some(true) {
                    let (rows, _, _) = system_windows(target.app.pid, control).map_err(unknown)?;
                    window = rows
                        .into_iter()
                        .find(|row| row.id == before.id && row.window_id == before.window_id);
                }
            }
            if matches!(action, SystemAction::Raise { .. }) {
                let order = system_window_order(target.app.pid, control).map_err(unknown)?;
                front_within_app = Some(order.first().copied() == before.window_id);
                app_window_order = Some(order);
                became_main = window.as_ref().and_then(|window| window.main);
                if cached_input_policy(&target.app)
                    .ok()
                    .is_some_and(|policy| policy.gtk)
                {
                    let deadline = Instant::now() + Duration::from_secs(2);
                    loop {
                        checkpoint().map_err(unknown)?;
                        gtk_focused = system_window_focused(target.app.pid, &before.id, control);
                        if gtk_focused == Some(true) || Instant::now() >= deadline {
                            break;
                        }
                        std::thread::sleep(Duration::from_millis(30));
                    }
                }
            }
            if matches!(action, SystemAction::Close { .. }) && !confirmed {
                sheet_presented = system_window_sheet(&element, control);
            }
            confirmed
        }
    };
    checkpoint().map_err(unknown)?;
    if (matches!(action, SystemAction::Quit)
        || matches!(action, SystemAction::Close { .. })
            && native
                .as_deref()
                .is_some_and(NSRunningApplication::isTerminated))
        && confirmed
    {
        app = None;
    } else if let Some(expected) = identity.as_ref() {
        app = Some(
            system_revalidate_handle(
                expected,
                native.as_deref().ok_or(EngineError::StaleObservation)?,
            )
            .map_err(unknown)?,
        );
    }
    let front_after = super::focus::frontmost_pid();
    let target_pid = identity.as_ref().map(|identity| identity.app.pid);
    let matched = before_window.as_ref().map(|_| {
        if matches!(action, SystemAction::Raise { .. }) {
            front_within_app.unwrap_or(false)
        } else {
            confirmed
        }
    });
    let on_target_display = placement.and_then(|placement| {
        window
            .as_ref()
            .and_then(|window| window.display_id)
            .map(|display| display == placement.target)
    });
    Ok(SystemActionResult {
        focus_guard_events: Vec::new(),
        status: if confirmed {
            "confirmed"
        } else {
            "unconfirmed"
        }
        .to_string(),
        confirmed,
        dispatched,
        unchanged: before_window.as_ref().map(|_| !dispatched),
        before: before_window.clone(),
        after: window.clone(),
        frontmost: SystemFrontmost {
            before_pid: front_before,
            after_pid: front_after,
            changed: front_before != front_after,
            target_activated: front_after == target_pid && front_before != target_pid,
        },
        matched,
        settled: before_window.as_ref().map(|_| confirmed),
        closed: matches!(action, SystemAction::Close { .. }).then_some(confirmed),
        sheet_presented,
        became_main,
        front_within_app,
        app_window_order,
        gtk_focused,
        requested: requested_frame,
        source_display_id: placement.map(|placement| placement.source),
        target_display_id: placement.map(|placement| placement.target),
        on_target_display,
        clamped: placement.map(|placement| placement.clamped),
        placement: None,
        frame_restored,
        app,
        window,
        requires_observation: true,
        elapsed_ms: started.elapsed().as_millis().min(u128::from(u64::MAX)) as u64,
    })
}
