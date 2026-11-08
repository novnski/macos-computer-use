impl DesktopOwner {
    fn move_to_desk(
        &mut self,
        options: &AgentDeskOptions,
        control: &RequestControl,
    ) -> Result<DesktopValue, EngineError> {
        let id = self
            .desk
            .display_id()
            .ok_or_else(|| desktop_error("agent_desk_not_enabled"))?;
        let app = resolve_target(
            options
                .target
                .as_ref()
                .ok_or_else(|| desktop_error("agent_desk_target_required"))?,
        )?;
        // Accessory (agent) apps with windows can be placed like regular apps; protected and
        // blocked apps (ensure_target_allowed) and system UI surfaces stay refused.
        ensure_target_allowed(&app)?;
        if is_system_ui_surface(&app) {
            return Err(EngineError::ProtectedTarget(
                "unsupported_system_surface".to_string(),
            ));
        }
        if app.pid == std::process::id() as i32 {
            return Err(desktop_error("invalid_target"));
        }
        self.allowed(control, Some(&app))?;
        let identity = desktop_process_identity(&app)?;
        let read = self.interventions.begin(app.pid);
        let (mut rows, elements, truncated) = system_windows(app.pid, control)?;
        if truncated {
            return Err(desktop_error("window_list_incomplete"));
        }
        for (row, element) in rows.iter_mut().zip(&elements) {
            if let Some(id) = topology_window_id(element) {
                row.window_id = Some(id);
            }
        }
        if options
            .window_id
            .is_some_and(|requested| !rows.iter().any(|row| row.window_id == Some(requested)))
        {
            return Err(desktop_error("wrong_window"));
        }
        let intervention = self.interventions.finish(read, true);
        self.interventions.validate(&intervention)?;
        desktop_same_process(&identity)?;
        let session_was_registered = self
            .desk
            .targets
            .get(&app.pid)
            .is_some_and(|target| target.sessions.contains(control.session_id()));
        let focus = self.focus.begin(control.session_id(), &app);
        let target = self
            .desk
            .targets
            .entry(app.pid)
            .or_insert_with(|| NativeDeskTarget {
                identity: identity.clone(),
                sessions: HashSet::new(),
                windows: Vec::new(),
                ignored: HashSet::new(),
                unsettled: HashMap::new(),
                observer: NativeDeskObserver::new(app.pid),
                intervention: intervention.clone(),
                _focus: focus,
            });
        if target.identity.launched_at != identity.launched_at
            || target.identity.executable != identity.executable
        {
            return Err(EngineError::ElementChanged);
        }
        target.sessions.insert(control.session_id().into());
        target.intervention = intervention;
        target
            .ignored
            .extend(options.baseline_window_ids.iter().copied());
        if options.window_id.is_some() {
            for row in &rows {
                if let Some(window) = row.window_id
                    && Some(window) != options.window_id
                {
                    target.ignored.insert(window);
                }
            }
        }
        // A window shown a moment ago can still read as not movable (not yet settable, or not yet
        // matched to its window-server row). Nothing is written for such a refusal, so its state
        // is read again for up to 1 s before the move is refused; no AX write is repeated.
        let settle = Instant::now() + Duration::from_secs(1);
        let (mut rows, mut elements) = (rows, elements);
        let mut result;
        let mut retry_error = None;
        loop {
            result = Vec::new();
            for (row, element) in rows.into_iter().zip(elements) {
                if options
                    .window_id
                    .is_some_and(|requested| row.window_id != Some(requested))
                    || row
                        .window_id
                        .is_some_and(|id| options.baseline_window_ids.contains(&id))
                {
                    continue;
                }
                control.check_before_dispatch()?;
                self.allowed(control, Some(&app))?;
                result.push(self.take_desk_window(
                    app.pid,
                    row,
                    element,
                    Some(control.session_id()),
                    id,
                )?);
            }
            let unsettled = !result.is_empty()
                && result
                    .iter()
                    .all(|row| row["status"] == "refused" && row["code"] == "window_not_movable")
                && self
                    .desk
                    .targets
                    .get(&app.pid)
                    .is_none_or(|target| target.windows.is_empty());
            if !unsettled || Instant::now() >= settle {
                break;
            }
            std::thread::sleep(Duration::from_millis(100));
            let read = self.interventions.begin(app.pid);
            let reread = control
                .check_before_dispatch()
                .and_then(|_| system_windows(app.pid, control));
            let (mut next, next_elements) = match reread {
                Ok((next, next_elements, false)) => (next, next_elements),
                Ok((_, _, true)) => break,
                Err(error) => {
                    retry_error = Some(error);
                    break;
                }
            };
            for (row, element) in next.iter_mut().zip(&next_elements) {
                if let Some(id) = topology_window_id(element) {
                    row.window_id = Some(id);
                }
            }
            let intervention = self.interventions.finish(read, true);
            if let Err(error) = self.interventions.validate(&intervention) {
                retry_error = Some(error);
                break;
            }
            (rows, elements) = (next, next_elements);
        }
        if let Some(error) = retry_error {
            if !session_was_registered && let Some(target) = self.desk.targets.get_mut(&app.pid) {
                target.sessions.remove(control.session_id());
            }
            self.desk
                .targets
                .retain(|_, target| !target.sessions.is_empty() || !target.windows.is_empty());
            return Err(error);
        }
        let pending = self
            .desk
            .targets
            .get(&app.pid)
            .is_none_or(|target| target.windows.is_empty());
        if pending && !matches!(options.action, AgentDeskAction::AdoptLaunched) {
            if !session_was_registered && let Some(target) = self.desk.targets.get_mut(&app.pid) {
                target.sessions.remove(control.session_id());
            }
            self.desk
                .targets
                .retain(|_, target| !target.sessions.is_empty() || !target.windows.is_empty());
            // Each window's own reason (window_not_movable, window_minimized, ...) and whether it
            // was put back, so the caller can decide without probing the window again.
            return Err(EngineError::Structured {
                code: "window_move_refused".into(),
                message: "Desktop operation refused: window move refused".into(),
                details: json!({"outcome":"refused","replay":false,"windows":result}),
            });
        }
        Ok(
            json!({"moved":result,"guarded":true,"pending":pending,"display":desktop_display_json(id),"requiresObservation":true}),
        )
    }
    fn take_desk_window(
        &mut self,
        pid: i32,
        row: SystemWindow,
        element: AXUIElement,
        session: Option<&str>,
        id: u32,
    ) -> Result<DesktopValue, EngineError> {
        let window_id = row
            .window_id
            .ok_or_else(|| desktop_error("window_identity_unavailable"))?;
        let target = self
            .desk
            .targets
            .get_mut(&pid)
            .ok_or_else(|| desktop_error("agent_desk_target_missing"))?;
        if let Some(window) = target
            .windows
            .iter_mut()
            .find(|window| window.id == window_id)
        {
            if let Some(session) = session {
                window.owners.insert(session.into());
            }
            return Ok(json!({"windowId":window_id,"status":"already_on_desk"}));
        }
        let mut budget = NativeAxReadBudget::successor(Instant::now() + Duration::from_secs(1));
        let minimized = system_bool(&element, "AXMinimized", &mut budget);
        let fullscreen = system_bool(&element, "AXFullScreen", &mut budget);
        if minimized != Some(false) || fullscreen == Some(true) || !row.movable || !row.actionable {
            return Ok(
                json!({"windowId":window_id,"status":"refused","code":if minimized==Some(true){"window_minimized"}else if fullscreen==Some(true){"window_fullscreen"}else{"window_not_movable"},"movable":row.movable,"actionable":row.actionable,"match":row.match_strategy,"minimizedRead":minimized.is_some()}),
            );
        }
        let original =
            desk_window_frame(&element).ok_or_else(|| desktop_error("window_frame_unavailable"))?;
        let bounds = desktop_visible_frame(id)
            .unwrap_or_else(|| desktop_cg_rect(CGDisplay::new(id).bounds()));
        let step = f64::from(self.desk.slots % 8) * 20.0;
        self.desk.slots = self.desk.slots.wrapping_add(1);
        let destination = WindowBounds {
            x: bounds.x + 20.0 + step,
            y: bounds.y + 20.0 + step,
            width: original.width.min((bounds.width - 200.0).max(100.0)),
            height: original.height.min((bounds.height - 200.0).max(100.0)),
        };
        if (destination.width != original.width || destination.height != original.height)
            && !row.resizable
        {
            return Ok(json!({"windowId":window_id,"status":"refused","code":"window_too_large"}));
        }
        let owners = session
            .map(|session| HashSet::from([session.to_string()]))
            .unwrap_or_else(|| target.sessions.clone());
        target.windows.push(NativeDeskWindow {
            element: element.clone(),
            id: window_id,
            original,
            placed: destination,
            owners,
            created: Instant::now(),
            reapplied: false,
        });
        // A durable journal is the precondition for the first AX write, including rollback.
        if let Err(error) = self.write_desk_journal() {
            self.desk
                .targets
                .get_mut(&pid)
                .expect("target retained")
                .windows
                .retain(|window| window.id != window_id);
            return Err(error);
        }
        let placed = desk_apply_frame(&element, destination);
        if let Ok(placed) = placed
            && desk_on_display(placed, id)
        {
            if let Some(window) = self.desk.targets.get_mut(&pid).and_then(|target| {
                target
                    .windows
                    .iter_mut()
                    .find(|window| window.id == window_id)
            }) {
                window.placed = placed;
            }
            self.write_desk_journal()?;
            return Ok(
                json!({"windowId":window_id,"status":"moved","original":desktop_rect(original),"frame":desktop_rect(placed)}),
            );
        }
        let restored = desk_apply_frame(&element, original)
            .is_ok_and(|frame| system_bounds_equal(frame, original));
        if restored {
            self.desk
                .targets
                .get_mut(&pid)
                .expect("target retained")
                .windows
                .retain(|window| window.id != window_id);
            self.write_desk_journal()?;
        }
        Ok(
            json!({"windowId":window_id,"status":"refused","code":"window_move_refused","restored":restored}),
        )
    }
    fn sweep_desk(&mut self) {
        let Some(desk_id) = self.desk.display_id() else {
            self.desk.pointer_on_desk = false;
            return;
        };
        // The desk only touches the user's displays at a corner, so the pointer should never be
        // there. Report it once per entry; the desk never moves the pointer back by itself.
        let pointer = hardware_pointer_location()
            .ok()
            .filter(|point| CGDisplay::new(desk_id).bounds().contains(point));
        if let Some(point) = pointer
            && !self.desk.pointer_on_desk
        {
            self.desk.event(
                json!({"type":"pointer_on_agent_desk","displayId":desk_id,"x":point.x,"y":point.y}),
            );
        }
        self.desk.pointer_on_desk = pointer.is_some();
        unsafe {
            core_foundation_sys::runloop::CFRunLoopRunInMode(
                core_foundation_sys::runloop::kCFRunLoopDefaultMode,
                0.001,
                1,
            );
        }
        let lost = self.desk.display.as_ref().is_some_and(|display| {
            display.lost.load(Ordering::Acquire) || !CGDisplay::new(display.id).is_online()
        });
        if lost {
            self.desk.owners.clear();
            let rows = self.release_desk(None, None, None);
            self.desk.display = None;
            self.desk
                .event(json!({"kind":"agent_desk_lost","released":rows}));
            return;
        }
        if self.operator.overview().paused {
            self.stop_desktop(None);
            return;
        }
        let control = RequestControl::with_timeout(Duration::from_secs(2));
        let Ok(_lock) = super::action_lock::ActionLock::acquire_controlled(&control) else {
            return;
        };
        let Some(id) = self.desk.display_id() else {
            return;
        };
        let pids = self.desk.targets.keys().copied().collect::<Vec<_>>();
        for pid in pids {
            let Some(target) = self.desk.targets.get_mut(&pid) else {
                continue;
            };
            if target.sessions.is_empty() {
                continue;
            }
            if let Err(error) = desktop_same_process(&target.identity) {
                if matches!(error, EngineError::ElementChanged) || process_terminated(pid) {
                    self.desk.targets.remove(&pid);
                    let _ = self.write_desk_journal();
                }
                continue;
            }
            if self.interventions.validate(&target.intervention).is_err() {
                continue;
            }
            if target.sessions.iter().all(|session| {
                self.operator
                    .require_allowed(session, Some(&desktop_target_key(&target.identity.app)))
                    .is_err()
            }) {
                continue;
            }
            if target.observer.is_none() {
                target.observer = NativeDeskObserver::new(pid);
            }
            let mut relinquished = Vec::new();
            target.windows.retain_mut(|window| {
                let Some(frame) = desk_window_frame(&window.element) else {
                    return !matches!(window.element.role(), Err(accessibility::Error::Ax(-25202)));
                };
                if desk_on_display(frame, id) {
                    return true;
                }
                if window.created.elapsed() < Duration::from_secs(3) && !window.reapplied {
                    window.reapplied = true;
                    let _ = desk_apply_frame(&window.element, window.placed);
                    return true;
                }
                target.ignored.insert(window.id);
                relinquished.push(window.id);
                false
            });
            for window_id in relinquished {
                self.desk
                    .event(json!({"kind":"window_left_agent_desk","pid":pid,"windowId":window_id}));
            }
            let read_control = RequestControl::with_timeout(Duration::from_millis(500));
            let Ok((mut rows, elements, false)) = system_windows(pid, &read_control) else {
                continue;
            };
            for (row, element) in rows.iter_mut().zip(&elements) {
                if let Some(id) = topology_window_id(element) {
                    row.window_id = Some(id);
                }
            }
            for (row, element) in rows.into_iter().zip(elements) {
                if self.desk.targets.get(&pid).is_some_and(|target| {
                    row.window_id.is_some_and(|id| {
                        !target.ignored.contains(&id)
                            && !target.windows.iter().any(|window| window.id == id)
                    })
                }) {
                    match self.take_desk_window(pid, row, element, None, id) {
                        Ok(event) => {
                            if event["status"] == "refused"
                                && let Some(id) = event["windowId"]
                                    .as_u64()
                                    .and_then(|id| u32::try_from(id).ok())
                                && let Some(target) = self.desk.targets.get_mut(&pid)
                            {
                                let first = *target.unsettled.entry(id).or_insert_with(Instant::now);
                                if event["code"] == "window_not_movable"
                                    && first.elapsed() < Duration::from_secs(2)
                                {
                                    continue;
                                }
                                target.unsettled.remove(&id);
                                target.ignored.insert(id);
                            }
                            let guarded = event["status"] == "moved";
                            let window = event["windowId"].clone();
                            self.desk.event(event);
                            if guarded {
                                self.desk.event(json!({"type":"window_guarded","pid":pid,"windowId":window}));
                            }
                        }
                        Err(_) => break,
                    }
                }
            }
        }
        let _ = self.write_desk_journal();
    }
}
