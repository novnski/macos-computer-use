impl LocalEngine {
    pub fn operator_hide_cursors(&self) {
        let mut state = self
            .presentation
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        for row in &mut state.entries {
            row.entry.target = None;
        }
        Presentation::changed(&mut state);
    }

    pub fn operator_take_setup_request(&self) -> bool {
        self.presentation
            .setup_requested
            .swap(false, std::sync::atomic::Ordering::AcqRel)
    }
    pub(crate) fn record_browser_activity(
        &self,
        pid: i32,
        operation: String,
        delivery: String,
        control: &RequestControl,
    ) -> Result<(), EngineError> {
        let session=control.session_id();
        if ![
            "browser.new_tab",
            "browser.close",
            "browser.goto",
            "browser.back",
            "browser.forward",
            "browser.reload",
            "browser.click",
            "browser.fill",
            "browser.type",
            "browser.select",
            "browser.check",
            "browser.uncheck",
            "browser.scroll",
            "browser.mark",
            "browser.name_session",
            "browser.resolve_dialog",
            "browser.download",
            "browser.keypress",
            "browser.clipboard_write",
        ]
        .contains(&operation.as_str())
            || !["not_delivered", "delivered_unverified", "unknown"].contains(&delivery.as_str())
            || pid <= 0
        {
            return Err(EngineError::InvalidInput("invalid browser feedback".into()));
        }
        let row = ActivityEntry {
            id: uuid::Uuid::new_v4().to_string(),
            session: session.into(),
            client: control.activity_client().unwrap_or("MCP client").into(),
            operation,
            state: if delivery == "unknown" {
                "failed"
            } else if delivery == "not_delivered" {
                "refused"
            } else {
                "finished"
            }
            .into(),
            started_ms: now_ms(),
            duration_ms: 0,
            app_pid: Some(pid),
            app_name: Some("Browser".into()),
            target_key: None,
            target: None,
            window_bounds: None,
            delivery,
            error_code: None,
            summary: control.activity_summary().map(str::to_owned),
            thumbnail: None,
            effect:None,
            window_id:None,
        };
        self.presentation.begin(row);
        Ok(())
    }
    pub fn activity_snapshot(&self) -> Vec<ActivityEntry> {
        self.presentation.snapshot()
    }
    pub(crate) fn session_activity(&self, session: &str, limit: usize) -> Vec<ActivityEntry> {
        let state = self.presentation.state.lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let rows: Vec<_> = if let Some(retained) = &state.retained_activity {
            retained.iter().rev().filter(|row| row.session == session)
                .take(limit.min(500)).cloned().collect()
        } else {
            state.entries.iter().rev().map(|row| &row.entry)
                .filter(|row| row.session == session)
                .take(limit.min(500)).cloned().collect()
        };
        drop(state);
        rows.into_iter()
            .map(|mut row| {
                row.target = None;
                row.window_bounds = None;
                row
            })
            .collect()
    }
    /// App-only snapshot of its retained journal. No disk access or notification is performed
    /// here; session reads still filter every row, and the app remains the sole retention owner.
    pub fn operator_publish_activity(&self, mut rows: Vec<ActivityEntry>) {
        if rows.len() > 5000 { rows.drain(..rows.len() - 5000); }
        for row in &mut rows {
            row.target = None;
            row.window_bounds = None;
            row.window_id = None;
        }
        self.presentation.state.lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .retained_activity = Some(rows);
    }
    pub fn operator_activity_tasks(&self) -> Vec<ActivityTask> {
        let mut tasks = self
            .presentation
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .tasks
            .values()
            .cloned()
            .collect::<Vec<_>>();
        if std::env::var("MACOS_COMPUTER_USE_ACTIVITY").as_deref() == Ok("off") {
            return tasks;
        }
        // Read the registry after releasing the presentation lock: writer callbacks acquire
        // status before presentation. Keeping these locks separate avoids an inverted order.
        let recordings = self.recordings.operator_snapshot();
        let operator = self.operator.overview();
        let mut recording_tasks = Vec::new();
        if !operator.paused && !operator.stopped_all {
            for (session, status) in recordings {
                let key = presentation_app_key(&status.app);
                if operator.stopped_targets.iter().any(|target| {
                    key.as_ref() == Some(&target.key) && target.sessions.contains(&session)
                }) {
                    continue;
                }
                let started_ms = chrono::DateTime::parse_from_rfc3339(&status.started_at)
                    .map(|date| date.timestamp_millis().max(0) as u64)
                    .unwrap_or_default();
                recording_tasks.push(ActivityTask {
                    session,
                    client: "MCP client".into(),
                    started_ms,
                    last_request_ms: started_ms,
                    in_flight: 1,
                    app_pid: Some(status.app.pid),
                    app_name: Some(
                        status
                            .app
                            .name
                            .chars()
                            .filter(|c| !c.is_control())
                            .take(120)
                            .collect(),
                    ),
                    target_key: key,
                    display_requested: false,
                    operation: "recording".into(),
                });
            }
        }
        // The session task map retains its 256-row bound. Recording admission is separately
        // capped at four, so the combined view is at most 260 without hiding another task.
        tasks.extend(recording_tasks);
        tasks
    }
    pub fn subscribe_activity(&self) -> Receiver<()> {
        self.presentation.subscribe()
    }
    /// Operator-only local API: intentionally absent from EngineRequest and MCP.
    pub fn refresh_presentation(&self) {
        let mut state = self
            .presentation
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        Presentation::changed(&mut state);
    }
    pub fn clear_activity(&self) {
        self.presentation.clear();
    }
    pub(crate) fn presentation_begin(
        &self,
        request: &EngineRequest,
        control: &RequestControl,
    ) -> Option<String> {
        let summary = match request {
            EngineRequest::ActionContract(options) => options.options.summary.clone(),
            EngineRequest::StartApp(options) => options.summary.clone(),
            EngineRequest::QuitApp(options) => options.summary.clone(),
            _ => None,
        };
        let request = if let EngineRequest::ActionContract(options) = request {
            &*options.request
        } else {
            request
        };
        if matches!(request, EngineRequest::BrowserClipboard { .. }) {
            return None;
        }
        // Clipboard reads are not mutations, but they read other apps' data, so the operator sees
        // them like any other non-passive call (docs/features/permissions.md, item 37).
        if std::env::var("MACOS_COMPUTER_USE_ACTIVITY").as_deref() == Ok("off")
            || !(crate::is_native_mutation(request) || matches!(request, EngineRequest::Clipboard(_)))
        {
            return None;
        }
        let target = match request {
            EngineRequest::SecondaryAction(options) => Some((
                options.observation_id.as_str(),
                Some(options.element_id.as_str()),
            )),
            EngineRequest::ScrollTo(options) => Some((
                options.observation_id.as_str(),
                Some(options.element_id.as_str()),
            )),
            EngineRequest::ContextMenu(options) => Some((
                options.observation_id.as_str(),
                Some(options.element_id.as_str()),
            )),
            EngineRequest::CompatibilityAction(x) => Some((x.observation_id.as_str(),match &x.target{crate::InputTarget::Element{element_id}=>Some(element_id.as_str()),_=>None})),
            EngineRequest::Batch(x) | EngineRequest::Workflow(x) => {
                Some((x.observation_id.as_str(), None))
            }
            EngineRequest::Press(x) => {
                Some((x.observation_id.as_str(), Some(x.element_id.as_str())))
            }
            EngineRequest::Click(x) => {
                Some((x.observation_id.as_str(), Some(x.element_id.as_str())))
            }
            EngineRequest::MovePointer(x) => {
                Some((x.observation_id.as_str(), Some(x.element_id.as_str())))
            }
            EngineRequest::Scroll(x) => {
                Some((x.observation_id.as_str(), Some(x.element_id.as_str())))
            }
            EngineRequest::AxAction(x) => {
                Some((x.observation_id.as_str(), Some(x.element_id.as_str())))
            }
            EngineRequest::SetValue(x) => {
                Some((x.observation_id.as_str(), Some(x.element_id.as_str())))
            }
            EngineRequest::SelectText(x) => {
                Some((x.observation_id.as_str(), Some(x.element_id.as_str())))
            }
            EngineRequest::InsertText(x) => {
                Some((x.observation_id.as_str(), Some(x.element_id.as_str())))
            }
            EngineRequest::PressKey(x) => x.observation_id.as_deref().map(|id| (id, None)),
            EngineRequest::TypeText(x) => Some((x.observation_id.as_str(), None)),
            EngineRequest::Drag(x) => Some((x.observation_id.as_str(), None)),
            _ => None,
        };
        let (mut pid, mut name, mut key, bounds, window_bounds,window_id) = target
            .and_then(|(id, element_id)| {
                let store = self.observation_store();
                let stored = store
                    .active
                    .get(id)
                    .filter(|row| row.owner_session == control.session_id() && row.created.elapsed() <= store.ttl)?;
                let element = element_id
                    .and_then(|id| stored.elements.iter().find(|e| e.id == id))
                    .or_else(|| stored.elements.iter().find(|e| e.focused == Some(true)));
                let mut ancestor = element;
                let mut window_bounds = None;
                for _ in 0..34 {
                    let Some(row) = ancestor else {
                        break;
                    };
                    if row.role.as_deref() == Some("AXWindow") {
                        window_bounds = row.frame;
                        break;
                    }
                    ancestor = row
                        .parent_id
                        .as_ref()
                        .and_then(|id| stored.elements.iter().find(|e| e.id == *id));
                }
                Some((
                    Some(stored.app.pid),
                    Some(
                        stored
                            .app
                            .name
                            .chars()
                            .filter(|c| !c.is_control())
                            .take(120)
                            .collect(),
                    ),
                    presentation_app_key(&stored.app),
                    element.and_then(|e| e.frame),
                    window_bounds,
                    window_bounds.and_then(|bounds|{let mut candidates=stored.windows.iter().filter(|w|(w.bounds.x-bounds.x).abs()<2.&&(w.bounds.y-bounds.y).abs()<2.&&(w.bounds.width-bounds.width).abs()<2.&&(w.bounds.height-bounds.height).abs()<2.);let first=candidates.next()?;(candidates.next().is_none()).then_some(first.window_id)}),
                ))
            })
            .unwrap_or((None, None, None, None, None,None));
        if let EngineRequest::Structured(options) = request {
            if options.action == "script_run" {
                if let Some((app, _, _)) = options.args["app"]
                    .as_str()
                    .and_then(|identity| crate::native::structured_target(identity).ok())
                {
                    pid = Some(app.pid);
                    name = Some(app.name);
                    key = app.bundle_id;
                }
            } else if options.action == "shortcut_run" {
                let label = format!(
                    "Shortcuts: {}",
                    options.args["name"]
                        .as_str()
                        .unwrap_or_default()
                        .chars()
                        .take(120)
                        .collect::<String>()
                );
                key = Some(format!("name:{label}"));
                name = Some(label);
            }
        }
        let entry = ActivityEntry {
            id: uuid::Uuid::new_v4().to_string(),
            session: control.session_id().chars().take(160).collect(),
            client: control.activity_client().unwrap_or("MCP client").to_owned(),
            operation:match request{EngineRequest::CompatibilityAction(options)=>options.operation.activity_label(),_=>crate::engine_operation(request).trim_start_matches("engine.")}.into(),
            state: "waiting".into(),
            started_ms: now_ms(),
            duration_ms: 0,
            app_pid: pid,
            app_name: name,
            target_key: key,
            target: bounds,
            window_bounds,
            delivery: "pending".into(),
            error_code: None,
            summary: summary.or_else(|| control.activity_summary().map(str::to_owned)),
            thumbnail: None,
            effect:None,
            window_id,
        };
        Some(self.presentation.begin(entry))
    }
    pub(crate) fn presentation_acting(&self, id: Option<&str>) {
        if let Some(id) = id {
            self.presentation.state(id, "acting");
        }
    }
    pub(crate) fn presentation_finish(
        &self,
        id: Option<&str>,
        result: &Result<EngineResponse, EngineError>,
    ) {
        if let Some(id) = id {
            self.presentation.finish(id, result);
        }
    }
}

fn presentation_app_key(app:&crate::RunningApplication)->Option<String>{
    #[cfg(target_os="macos")] { crate::native::target_key(app) }
    #[cfg(not(target_os="macos"))] { app.bundle_id.clone() }
}
