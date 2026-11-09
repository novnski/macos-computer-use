impl LocalEngine {
    fn stop_start_placements(&self, session: &str) {
        self.forget_launch_wait(session);
        let mut watches = self
            .launch_placements
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        for ((owner, _, _), watch) in watches.iter() {
            if owner == session {
                watch.cancelled.store(true, Ordering::Release);
            }
        }
        watches.retain(|(owner, _, _), watch| {
            owner != session || !watch.settled.load(Ordering::Acquire)
        });
    }

    pub(crate) fn launch_placements_cleanup_ready(&self, session: &str) -> bool {
        let mut watches = self
            .launch_placements
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        watches.retain(|(owner, _, _), watch| {
            owner != session || !watch.settled.load(Ordering::Acquire)
        });
        !watches.keys().any(|(owner, _, _)| owner == session)
    }

    pub(crate) fn has_live_launch_placements(&self) -> bool {
        self.launch_placements
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .values()
            .any(|watch| !watch.settled.load(Ordering::Acquire))
    }

    fn start_placement_status(&self, session: &str) -> serde_json::Value {
        serde_json::Value::Array(
            self.launch_placements
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .iter()
                .filter(|((owner, _, _), _)| owner == session)
                .map(|(_, watch)| {
                    let mut report = watch
                        .report
                        .lock()
                        .unwrap_or_else(std::sync::PoisonError::into_inner)
                        .clone();
                    let settled = watch.settled.load(Ordering::Acquire);
                    let closing = watch.cancelled.load(Ordering::Acquire) && !settled;
                    report["closing"] = serde_json::json!(closing);
                    report["settled"] = serde_json::json!(settled);
                    if closing || settled {
                        report["active"] = serde_json::json!(false);
                    }
                    report
                })
                .collect(),
        )
    }

    fn start_placement(
        &self,
        app: &RunningApplication,
        baseline: Vec<u32>,
        fresh: bool,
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
        let report = serde_json::json!({"policy":"agent_display","active":true,"pid":app.pid,"bundleId":app.bundle_id,"fresh":fresh,"preexistingWindows":baseline.len(),"agentDisplayId":display,"handledWindows":[],"decision":topology["placement"]});
        let watch = app_lifecycle::LaunchPlacement {
            cancelled: Arc::new(AtomicBool::new(false)),
            settled: Arc::new(AtomicBool::new(false)),
            report: Arc::new(Mutex::new(report.clone())),
        };
        let key = (control.session_id().to_string(), app.pid, Uuid::new_v4());
        {
            let mut watches = self
                .launch_placements
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            watches.retain(|_, watch| !watch.settled.load(Ordering::Acquire));
            for ((owner, pid, _), previous) in watches.iter() {
                if owner == control.session_id() && *pid == app.pid {
                    previous.cancelled.store(true, Ordering::Release);
                }
            }
            if watches.len() >= 16 {
                return serde_json::json!({"policy":"agent_display","active":false,"reason":"placement_capacity_exhausted"});
            }
            watches.insert(key, watch.clone());
        }
        let engine = self.clone();
        let app = app.clone();
        let control = control.detached_for_session();
        let failed_control = control.clone();
        let failed_watch = watch.clone();
        let thread=std::thread::Builder::new().name("mcu-launch-placement".into()).spawn(move|| {
            let _settled=LaunchPlacementSettlement {settled:watch.settled.clone(),control:control.clone()};
            {
            let engine=engine;
            let _focus=engine.focus_guard.begin(control.session_id(),&app);
            let intervention=engine.interventions.finish(engine.interventions.begin(app.pid),true);
            let started=Instant::now();
            let mut seen=baseline.into_iter().collect::<std::collections::HashSet<_>>();
            let mut handled=Vec::new();
            let mut reason="session_ended".to_string();
            while !watch.cancelled.load(Ordering::Acquire) {
                let checkpoint=|| {
                    if watch.cancelled.load(Ordering::Acquire) {return Err(EngineError::CancelledBeforeDispatch);}
                    control.check_before_dispatch()?;
                    engine.require_operator(&control,&app)?;
                    engine.interventions.validate(&intervention)
                };
                if let Err(error)=checkpoint() {reason=error.code().to_string();break;}
                if let Ok(_lock)=action_lock::ActionLock::acquire_controlled(&control) {
                    let result=objc2::rc::autoreleasepool(|_|native::place_start_windows(&app,display,&mut seen,&control,&checkpoint,&intervention));
                    match result {
                        Ok(moved)=>{
                            handled.extend(moved);
                            watch.report.lock().unwrap_or_else(std::sync::PoisonError::into_inner)["handledWindows"]=serde_json::json!(handled);
                        }
                        Err(error)=>{reason=error.code().to_string();break;}
                    }
                }
                let pause=if started.elapsed()<Duration::from_secs(20) {250} else {1_000};
                for _ in 0..pause/25 {
                    if watch.cancelled.load(Ordering::Acquire) {break;}
                    std::thread::sleep(Duration::from_millis(25));
                }
            }
            watch.cancelled.store(true,Ordering::Release);
            let mut report=watch.report.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
            report["active"]=serde_json::json!(false);report["reason"]=serde_json::json!(reason);
            }
        });
        if thread.is_err() {
            failed_watch.cancelled.store(true, Ordering::Release);
            let mut report = failed_watch
                .report
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            report["active"] = serde_json::json!(false);
            report["reason"] = serde_json::json!("placement_watch_unavailable");
            let returned = report.clone();
            drop(report);
            // Release the report lock before notifying cleanup. No native thread was started.
            failed_watch.settled.store(true, Ordering::Release);
            failed_control.notify_cleanup_changed();
            return returned;
        }
        report
    }
}

struct LaunchPlacementSettlement {
    settled: Arc<AtomicBool>,
    control: RequestControl,
}
impl Drop for LaunchPlacementSettlement {
    fn drop(&mut self) {
        // Declared before native/focus/intervention scopes, so this is their final Drop fence.
        self.settled.store(true, Ordering::Release);
        self.control.notify_cleanup_changed();
    }
}
