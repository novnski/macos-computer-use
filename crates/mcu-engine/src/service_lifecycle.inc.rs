const LAUNCH_WAIT_TTL: Duration = Duration::from_secs(120);

struct LaunchWaitBaseline {
    identity: system::AppIdentity,
    fresh: bool,
    window_ids: Vec<u32>,
}

struct LaunchWaitSlot {
    token: Uuid,
    created: Instant,
    baseline: Option<LaunchWaitBaseline>,
}

impl LocalEngine {
    fn reserve_launch_wait(
        slots: &mut HashMap<String, LaunchWaitSlot>,
        session: &str,
    ) -> Option<Uuid> {
        slots.retain(|_, slot| slot.created.elapsed() < LAUNCH_WAIT_TTL);
        if slots.len() >= 1024 && !slots.contains_key(session) {
            return None;
        }
        let token = Uuid::new_v4();
        slots.insert(
            session.to_owned(),
            LaunchWaitSlot {
                token,
                created: Instant::now(),
                baseline: None,
            },
        );
        Some(token)
    }

    fn forget_launch_wait(&self, session: &str) {
        self.launch_waits
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .remove(session);
    }

    fn take_launch_wait(
        &self,
        session: &str,
        app: &RunningApplication,
    ) -> Option<LaunchWaitBaseline> {
        let mut slots = self
            .launch_waits
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let slot = slots.get(session)?;
        if slot.baseline.as_ref()?.identity.app.pid != app.pid {
            return None;
        }
        let slot = slots.remove(session)?;
        if slot.created.elapsed() >= LAUNCH_WAIT_TTL {
            return None;
        }
        slot.baseline
    }

    fn start_app(
        &self,
        options: StartAppOptions,
        control: &RequestControl,
        launch_wait: Option<Uuid>,
    ) -> Result<serde_json::Value, EngineError> {
        self.operator.require_allowed(control.session_id(), None)?;
        if options
            .placement
            .as_deref()
            .is_some_and(|value| !matches!(value, "agent_display" | "none"))
            || options
                .summary
                .as_ref()
                .is_some_and(|value| value.chars().count() > 200)
        {
            return Err(EngineError::InvalidInput(
                "invalid app launch placement or summary".into(),
            ));
        }
        if options.on_agent_desk {
            crate::desktop::require_agent_desk_release()?;
            let status = self.lifecycle_desktop_request(
                serde_json::json!({"method":"agent_desk","action":"status"}),
                control,
            )?;
            if status["enabled"] != true {
                return Err(EngineError::InvalidInput("agent_desk_not_enabled".into()));
            }
        }
        let plan = native::prepare_start(&options, control)?;
        self.require_operator(control, &plan.app)?;
        let previous = native::applications()?.frontmost;
        let previous_space = native::desktop_focus_baseline();
        let read = previous
            .as_ref()
            .map(|previous| self.interventions.begin(previous.pid));
        let intervention = read.map(|read| self.interventions.finish(read, true));
        let focus = Mutex::new(None);
        let identity = native::start_application(
            &plan,
            control,
            || {
                self.require_operator(control, &plan.app)?;
                if let Some(intervention) = &intervention {
                    self.interventions.validate(intervention)?;
                }
                Ok(())
            },
            |app| {
                *focus
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner) =
                    Some(self.focus_guard.track_background_launch(
                        control.session_id(),
                        app,
                        previous.as_ref().map(|previous| previous.pid),
                        previous_space.clone(),
                    ));
            },
        )?;
        if let (Some(token), Some(window_ids)) = (launch_wait, plan.wait_window_ids)
            && control.check_after_dispatch().is_ok()
        {
            let mut slots = self
                .launch_waits
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if let Some(slot) = slots
                .get_mut(control.session_id())
                .filter(|slot| slot.token == token)
            {
                slot.created = Instant::now();
                slot.baseline = Some(LaunchWaitBaseline {
                    identity: identity.clone(),
                    fresh: plan.running.is_none(),
                    window_ids,
                });
            }
        }
        let app = &identity.app;
        let mut result = serde_json::json!({"status":"dispatched","app":{"pid":app.pid,"bundleId":app.bundle_id,"name":app.name,"path":plan.launch.path,"isFrontmost":app.active,"isRunning":true},"requiresObservation":true});
        if !plan.documents.is_empty() {
            result["opened"] = serde_json::json!(plan.documents);
        }
        if let Some(summary) = options.summary {
            result["summary"] = serde_json::json!(summary);
        }
        if options.on_agent_desk {
            result["agentDesk"]=match self.lifecycle_desktop_request(serde_json::json!({"method":"agent_desk","action":"adopt_launched","target":{"kind":"pid","pid":app.pid},"baselineWindowIds":plan.baseline_window_ids,"force":false}),control) {
                Ok(adopted)=>adopted,
                Err(error)=>serde_json::json!({"status":"unknown","error":{"code":error.code(),"message":error.to_string()}}),
            };
            result["placement"] = serde_json::json!({"policy":"agent_desk","active":false,"reason":if result["agentDesk"].get("error").is_some(){"Agent Desk adoption was not confirmed; the launch was dispatched"}else{"the Agent Desk adopted the launch"}});
        } else if options.placement.as_deref() == Some("none") {
            result["placement"] = serde_json::json!({"policy":"none"});
        } else {
            result["placement"] = self.start_placement(
                app,
                plan.baseline_window_ids,
                plan.running.is_none(),
                control,
            );
        }
        Ok(result)
    }

    fn lifecycle_desktop_request(
        &self,
        request: serde_json::Value,
        control: &RequestControl,
    ) -> Result<serde_json::Value, EngineError> {
        let request = serde_json::from_value(request).map_err(|error| {
            EngineError::InvalidInput(format!("desktop surface unavailable: {error}"))
        })?;
        let response = serde_json::to_value(self.dispatch_request(request, control, None)?)
            .map_err(|error| EngineError::AccessibilityRead(error.to_string()))?;
        response
            .get("data")
            .cloned()
            .ok_or_else(|| EngineError::AccessibilityRead("desktop result unavailable".into()))
    }
}
