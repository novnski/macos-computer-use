impl LocalEngine {
    fn start_app(
        &self,
        options: StartAppOptions,
        control: &RequestControl,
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
        let read = previous
            .as_ref()
            .map(|previous| self.interventions.begin(previous.pid));
        let intervention = read.map(|read| self.interventions.finish(read, true));
        let focus = Mutex::new(None);
        let app = native::start_application(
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
                    ));
            },
        )?;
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
            result["placement"] = serde_json::json!({"policy":"agent_desk","active":false,"reason":"the Agent Desk adopted the launch"});
        } else if options.placement.as_deref() == Some("none") {
            result["placement"] = serde_json::json!({"policy":"none"});
        } else {
            result["placement"] = self.start_placement(&app, plan.baseline_window_ids, control);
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
        let response = serde_json::to_value(self.dispatch_request(request, control)?)
            .map_err(|error| EngineError::AccessibilityRead(error.to_string()))?;
        response
            .get("data")
            .cloned()
            .ok_or_else(|| EngineError::AccessibilityRead("desktop result unavailable".into()))
    }

    fn start_placement(
        &self,
        app: &RunningApplication,
        baseline: Vec<u32>,
        control: &RequestControl,
    ) -> serde_json::Value {
        if !native::permissions().accessibility {
            return serde_json::json!({"policy":"agent_display","active":false,"reason":"accessibility_permission_required"});
        }
        let topology = match self.lifecycle_desktop_request(
            serde_json::json!({"method":"desktop_read","kind":"topology","limit":200}),
            control,
        ) {
            Ok(topology) => topology,
            Err(error) => {
                return serde_json::json!({"policy":"agent_display","active":false,"reason":error.code()});
            }
        };
        let Some(display) = topology["agentDisplay"]
            .as_u64()
            .and_then(|value| u32::try_from(value).ok())
        else {
            return serde_json::json!({"policy":"agent_display","active":false,"reason":"single_display","decision":topology["placement"]});
        };
        let engine = self.clone();
        let app = app.clone();
        let control = control.clone();
        let preexisting = baseline.len();
        let thread = std::thread::Builder::new()
            .name("mcu-launch-placement".into())
            .spawn(move || {
                let _focus = engine.focus_guard.begin(control.session_id(), &app);
                let mut seen = baseline
                    .into_iter()
                    .collect::<std::collections::HashSet<_>>();
                let until = Instant::now() + Duration::from_secs(30);
                while Instant::now() < until
                    && control.check_before_dispatch().is_ok()
                    && engine.require_operator(&control, &app).is_ok()
                {
                    if let Ok(_lock) = action_lock::ActionLock::acquire_controlled(&control) {
                        let result = objc2::rc::autoreleasepool(|_| {
                            native::place_start_windows(&app, display, &mut seen, &control)
                        });
                        if result.is_err() {
                            break;
                        }
                    }
                    std::thread::sleep(Duration::from_millis(100));
                }
            });
        serde_json::json!({"policy":"agent_display","active":thread.is_ok(),"fresh":preexisting==0,"preexistingWindows":preexisting,"agentDisplayId":display,"watchMs":30_000,"decision":topology["placement"]})
    }
}
