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
        .find(|window| window.id == id && window.actionable)
        .ok_or(EngineError::ElementNotObserved)?;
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
    consume: impl FnOnce() -> Result<(), EngineError>,
    checkpoint: impl Fn() -> Result<(), EngineError>,
    launched: impl Fn(&RunningApplication),
) -> Result<SystemActionResult, EngineError> {
    let started = Instant::now();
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
            let requested = system_window_request(&row, action, &authority.snapshot.displays)?;
            element
                .set_messaging_timeout(system_action_timeout(control, 0.5)?)
                .map_err(|_| EngineError::ActionPreparation("window_timeout_setup".to_string()))?;
            Some((row, element, requested))
        }
        _ => {
            return Err(EngineError::InvalidInput(
                "unsupported system action".into(),
            ));
        }
    };
    consume()?;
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
            loop {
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
            }
        }
        _ => {
            let (before, _, requested) = prepared.ok_or(EngineError::StaleObservation)?;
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
            confirmed
        }
    };
    checkpoint().map_err(unknown)?;
    if matches!(action, SystemAction::Quit) && confirmed {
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
    Ok(SystemActionResult {
        focus_guard_events:Vec::new(),
        status: if confirmed {
            "confirmed"
        } else {
            "unconfirmed"
        }
        .to_string(),
        confirmed,
        frame_restored,
        app,
        window,
        requires_observation: true,
        elapsed_ms: started.elapsed().as_millis().min(u128::from(u64::MAX)) as u64,
    })
}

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
    if super::focus::frontmost_pid() != Some(pid) {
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
