impl FocusGuard {
    pub(crate) fn allow_session(&self, session: &str, pid: i32, duration: Duration) {
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let deadline = Instant::now() + duration;
        let previous = state
            .pending_allows
            .entry((session.to_string(), pid))
            .or_insert(deadline);
        *previous = (*previous).max(deadline);
        if let Some(target) = state.targets.get_mut(&pid) {
            target.allowed_until = target.allowed_until.max(deadline);
        }
    }

    pub(crate) fn note_read_target(&self, session: &str, app: &RunningApplication) {
        let previous = frontmost_pid()
            .filter(|pid| *pid > 0 && *pid != app.pid && *pid != std::process::id() as i32);
        let now = Instant::now();
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if previous.is_some() {
            state.previous_pid = previous;
        }
        let allowed = state
            .pending_allows
            .get(&(session.to_string(), app.pid))
            .copied()
            .unwrap_or(now);
        let target = state.targets.entry(app.pid).or_insert_with(|| Target {
            name: app.name.clone(),
            bundle_id: app.bundle_id.clone(),
            sessions: HashSet::new(),
            previous: previous.map(|pid| PreviousApp { pid }),
            in_flight: 0,
            causal_until: now,
            allowed_until: allowed,
            front_seen: app.active,
            space_baseline: None,
        });
        target.name.clone_from(&app.name);
        target.bundle_id.clone_from(&app.bundle_id);
        target.sessions.insert(session.to_string());
    }

    pub(crate) fn legacy_status(&self) -> serde_json::Value {
        let state = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let sessions = state
            .targets
            .values()
            .flat_map(|target| target.sessions.iter())
            .collect::<HashSet<_>>()
            .len();
        let now = Instant::now();
        let mut targets=state.targets.iter().map(|(pid,target)|serde_json::json!({"bundleId":target.bundle_id.clone().unwrap_or_default(),"name":target.name,"pids":[pid],"inFlight":target.in_flight>0,"agentCausal":target.in_flight>0 || now<target.causal_until,"spaceBaseline":target.space_baseline.is_some()})).collect::<Vec<_>>();
        targets.sort_by_key(|target| target["pids"][0].as_i64());
        let mut output = serde_json::json!({"active":!state.targets.is_empty(),"sessions":sessions,"userInputSeconds":USER_INPUT_WINDOW_SECONDS,"agentCausalSeconds":CAUSAL_WINDOW.as_secs_f64(),"frontProcessFallback":activation_functions().is_some(),"listenEventAccess":unsafe{CGPreflightListenEventAccess()},"counts":state.counts,"targets":targets});
        if let Some(pid) = state.previous_pid
            && let Some(app) = NSRunningApplication::runningApplicationWithProcessIdentifier(pid)
        {
            output["previousApp"] = serde_json::json!({"pid":pid,"bundleId":app.bundleIdentifier().map(|id|id.to_string()).unwrap_or_default()});
        }
        if let Some(event) = state.events.last() {
            let mut event = legacy_focus_event(event);
            if let Some(at) = &state.last_event_at {
                event["at"] = serde_json::json!(at);
            }
            output["lastEvent"] = event;
        }
        output
    }

    pub(crate) fn take_session_events(&self, session: &str) -> Vec<serde_json::Value> {
        self.state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .pending_events
            .remove(session)
            .unwrap_or_default()
    }

    pub(crate) fn return_session_events(&self, session: &str, mut events: Vec<serde_json::Value>) {
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        events.extend(state.pending_events.remove(session).unwrap_or_default());
        if events.len() > 50 {
            events.drain(..events.len() - 50);
        }
        state.pending_events.insert(session.to_string(), events);
    }
}

fn legacy_focus_event(event: &FocusGuardEvent) -> serde_json::Value {
    let mut value = serde_json::to_value(event)
        .unwrap_or_else(|_| serde_json::json!({"type":"focus_guard_event_unavailable"}));
    if let Some(object) = value.as_object_mut()
        && let Some(kind) = object.remove("kind")
    {
        object.insert("type".into(), kind);
    }
    value
}
