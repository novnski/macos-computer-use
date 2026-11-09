pub fn capture_display(
    options: &super::DisplayCaptureOptions,
    control: &RequestControl,
    require_operator: impl Fn(&RunningApplication) -> Result<(), EngineError>,
) -> Result<super::DisplayCapture, EngineError> {
    control.check_before_dispatch()?;
    let started = Instant::now();
    let mut control = control.clone();
    control.deadline = Some(
        control
            .deadline
            .map_or(started + Duration::from_secs(8), |deadline| {
                deadline.min(started + Duration::from_secs(8))
            }),
    );
    let control = &control;
    let grants = permissions();
    if !grants.accessibility {
        return Err(EngineError::AccessibilityNotAllowed);
    }
    if !grants.screen_recording {
        return Err(EngineError::ScreenRecordingNotAllowed);
    }
    capture_require_confirmation_status(capture_consent_snapshot())?;
    let display = display_capture_geometry(options.display_id)?;
    let requested = display_requested_pids(options, control)?;
    let rows = display_capture_rows(display.frame, control)?;
    let mut apps: HashMap<i32, Option<RunningApplication>> = HashMap::new();
    let mut never_capture_owners = HashSet::new();
    let mut never_capture_windows = 0;
    let mut not_requested = 0;
    let mut selected = Vec::new();
    for row in &rows {
        capture_checkpoint(control)?;
        if requested
            .as_ref()
            .is_some_and(|pids| !pids.contains(&row.pid))
        {
            not_requested += 1;
            continue;
        }
        if !apps.contains_key(&row.pid) {
            if apps.len() >= 50 {
                return Err(display_capture_error("display owner count exceeds bound"));
            }
            let candidate = resolve_target_candidate(&AppTarget::Pid { pid: row.pid }).ok();
            if candidate
                .as_ref()
                .is_some_and(|app| capture_exclusion_reason(app).is_some())
            {
                never_capture_owners.insert(row.pid);
            }
            let app = candidate
                .filter(display_app_eligible)
                .filter(|app| require_operator(app).is_ok());
            apps.insert(row.pid, app);
        }
        if apps[&row.pid].is_some() {
            if selected.len() >= 64 {
                return Err(display_capture_error("display window count exceeds bound"));
            }
            selected.push(row.clone());
        } else if never_capture_owners.contains(&row.pid) {
            never_capture_windows += 1;
        }
    }
    let excluded_apps = apps.values().filter(|app| app.is_none()).count();
    let width = display.pixel_width as u32;
    let height = display.pixel_height as u32;
    let mut rgba = [40, 40, 44, 255].repeat(width as usize * height as usize);
    let mut windows = Vec::new();
    let mut validations = Vec::new();
    // Quartz returns front to back. Compose only eligible window images, back to front.
    for row in selected.iter().rev() {
        capture_checkpoint(control)?;
        let app = apps[&row.pid].as_ref().expect("selected owner");
        let source_identity = crate::process_owner_identity(app.pid)?;
        require_operator(app)?;
        let fresh = resolve_target(&AppTarget::Pid { pid: row.pid })?;
        if !display_same_app(app, &fresh) || !display_app_eligible(&fresh) {
            return Err(display_capture_error(
                "selected app privacy or identity changed",
            ));
        }
        let root = AXUIElement::application(row.pid);
        let window = capture_window(&root, row.pid, Some(row.id), control)?;
        let ax_frame = capture_window_frame(&window, control)?;
        let regions = capture_secure_regions(&window, control)?;
        display_validate_privacy(ax_frame, &regions)?;
        require_operator(app)?;
        let fresh = resolve_target(&AppTarget::Pid { pid: row.pid })?;
        if !display_same_app(app, &fresh) || !display_app_eligible(&fresh) {
            return Err(display_capture_error(
                "selected app privacy changed during scan",
            ));
        }
        let bounds = CGRect::new(
            &CGPoint::new(row.frame.x, row.frame.y),
            &CGSize::new(row.frame.width, row.frame.height),
        );
        capture_require_confirmation_before_dispatch()?;
        capture_checkpoint(control)?;
        let captured = sck_window_rgba(row.pid, app.bundle_id.clone(), row.id, bounds, control);
        capture_record_consent_outcome(&captured);
        let mut raw = captured?;
        if capture_window_frame(&window, control)? != ax_frame
            || capture_secure_regions(&window, control)? != regions
        {
            return Err(display_capture_error("selected window privacy changed"));
        }
        display_redact_rgba(
            &mut raw.rgba,
            raw.width,
            raw.height,
            ax_frame,
            &regions,
            control,
        )?;
        compose_display_window(&mut rgba, &display, row, &raw, control)?;
        let translated = display_translate_regions(&regions, ax_frame, row.frame);
        if crate::process_owner_identity(app.pid)? != source_identity {
            return Err(display_capture_error("selected process identity changed"));
        }
        windows.push(super::DisplayCaptureWindow {
            source_identity: Some(source_identity),
            window_id: row.id,
            app: app.clone(),
            frame: row.frame,
            redacted_regions: translated,
        });
        validations.push((window, ax_frame, regions));
    }
    // All selected windows must remain unchanged across the complete composition, not just
    // across their own asynchronous capture. New selected-owner windows also invalidate it.
    let current = display_capture_rows(display.frame, control)?
        .into_iter()
        .filter(|row| apps.get(&row.pid).is_some_and(Option::is_some))
        .collect::<Vec<_>>();
    if current != selected {
        return Err(display_capture_error("selected display windows changed"));
    }
    let current_display = display_capture_geometry(options.display_id)?;
    if display.frame != current_display.frame
        || display.pixel_width != current_display.pixel_width
        || display.pixel_height != current_display.pixel_height
        || display.scale_x != current_display.scale_x
        || display.scale_y != current_display.scale_y
        || display.rotation_degrees != current_display.rotation_degrees
    {
        return Err(display_capture_error("display geometry changed"));
    }
    for (window, frame, regions) in validations {
        if capture_window_frame(&window, control)? != frame
            || capture_secure_regions(&window, control)? != regions
        {
            return Err(display_capture_error(
                "selected window privacy changed before output",
            ));
        }
    }
    let regions = windows
        .iter()
        .flat_map(|window| window.redacted_regions.iter().copied())
        .collect::<Vec<_>>();
    display_redact_rgba(&mut rgba, width, height, display.frame, &regions, control)?;
    capture_checkpoint(control)?;
    let png = encode_rgba(width, height, &rgba)?;
    capture_checkpoint(control)?;
    for app in apps.values().flatten() {
        require_operator(app)?;
        let fresh = resolve_target(&AppTarget::Pid { pid: app.pid })?;
        if !display_same_app(app, &fresh) || !display_app_eligible(&fresh) {
            return Err(display_capture_error(
                "selected app privacy or identity changed before output",
            ));
        }
    }
    capture_checkpoint(control)?;
    if !windows.is_empty() {
        capture_require_confirmation_answer()?;
    }
    capture_checkpoint(control)?;
    let confirmation = if windows.is_empty() {
        "not_needed_no_windows_captured"
    } else {
        capture_watch_first_confirmation();
        "capture_succeeded_system_confirmation_unverified"
    };
    windows.reverse();
    Ok(super::DisplayCapture {
        artifact: None,
        display,
        pixel_width: width,
        pixel_height: height,
        windows,
        excluded_windows: rows.len() - selected.len(),
        excluded_apps,
        excluded_never_capture: never_capture_windows,
        not_requested,
        redactions: regions.len(),
        capture_engine: "screen_capture_kit_window_composite".into(),
        background: "#28282c".into(),
        confirmation: confirmation.into(),
        png,
        elapsed_ms: started.elapsed().as_secs_f64() * 1_000.0,
    })
}
