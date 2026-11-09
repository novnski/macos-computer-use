use super::*;
impl LocalEngine {
    /// Cross-check a complete observation against the bounded native AXWindows inventory.
    /// This does not retroactively add a launch stamp to an earlier visual capture.
    pub(crate) fn workflow_ocr_window_inventory(
        &self,
        app: &RunningApplication,
        elements: &[ObservedElement],
        windows: &[ObservedWindow],
        complete: bool,
        intervention: &InterventionStatus,
        control: &RequestControl,
    ) -> Result<crate::system::AppIdentity, EngineError> {
        // Reason labels and counts only: never a title, value or other app content.
        let incomplete = |reason: &str| {
            fail(
                "observation_incomplete",
                &format!(
                    "The OCR window inventory is incomplete ({reason}; windows={})",
                    windows.len()
                ),
            )
        };
        if !complete || windows.is_empty() {
            return Err(incomplete("observation"));
        }
        let roots = elements
            .iter()
            .filter(|row| row.parent_id.is_none() && row.role.as_deref() == Some("AXWindow"))
            .collect::<Vec<_>>();
        if roots.len() != windows.len() || roots.iter().any(|row| row.frame.is_none()) {
            return Err(incomplete("roots"));
        }
        control.check_before_dispatch()?;
        self.require_operator(control, app)?;
        self.interventions.validate(intervention)?;
        let (snapshot, identity, _) = native::system_read(
            &SystemReadOptions::App {
                target: AppTarget::Pid { pid: app.pid },
            },
            control,
        )?;
        let identity = identity.ok_or(EngineError::ElementIdentityUnavailable)?;
        if snapshot.truncated
            || snapshot.app.as_ref().is_none_or(|live| {
                live.pid != app.pid || live.bundle_id != app.bundle_id || live.name != app.name
            })
            || identity.app.pid != app.pid
            || identity.app.bundle_id != app.bundle_id
            || identity.app.name != app.name
            || snapshot.windows.len() != windows.len()
        {
            return Err(incomplete("native_read"));
        }
        for (index, window) in windows.iter().enumerate() {
            if windows[..index]
                .iter()
                .any(|other| other.window_id == window.window_id)
            {
                return Err(incomplete("duplicate_id"));
            }
            let mut matching = snapshot
                .windows
                .iter()
                .filter(|other| other.window_id == Some(window.window_id));
            let Some(other) = matching.next() else {
                return Err(incomplete("id_missing"));
            };
            if matching.next().is_some() {
                return Err(incomplete("id_repeated"));
            }
            if !matches!(other.match_strategy.as_str(), "window_id" | "frame") {
                return Err(incomplete("match_strategy"));
            }
            if other.title != window.title {
                return Err(incomplete("title"));
            }
            if other.quartz_bounds.is_none_or(|bounds| {
                (bounds.x - window.bounds.x).abs() >= 2.0
                    || (bounds.y - window.bounds.y).abs() >= 2.0
                    || (bounds.width - window.bounds.width).abs() >= 2.0
                    || (bounds.height - window.bounds.height).abs() >= 2.0
            }) {
                return Err(incomplete("bounds"));
            }
        }
        control.check_before_dispatch()?;
        self.require_operator(control, app)?;
        self.interventions.validate(intervention)?;
        Ok(identity)
    }

    pub(crate) fn resolve_workflow_target(
        &self,
        step: &Value,
        target: &Value,
        options: &Value,
        control: &RequestControl,
        focus_sink: &mut Vec<Value>,
    ) -> Result<Resolved, EngineError> {
        let started = Instant::now();
        let timeout =
            number(step, "timeoutMs", number(options, "stepTimeoutMs", 5000)).clamp(1, 60_000);
        let cache = flag(options, "useCache", true)
            .then(|| step.get("cache"))
            .flatten();
        let mut waited = false;
        let mut focus_guard_events = Vec::new();
        loop {
            control.check_before_dispatch()?;
            let observation = self.guarded_observe(
                ObserveOptions::bounded(
                    AppTarget::Query {
                        query: text(step, "app").into(),
                    },
                    2000,
                    32,
                ),
                control,
            )?;
            if flag(target, "fragile", false) && target["point"].is_object() {
                let wanted = target["window"]["title"].as_str().unwrap_or("");
                let windows = observation
                    .windows
                    .iter()
                    .filter(|w| w.title == wanted)
                    .collect::<Vec<_>>();
                let [window] = windows.as_slice() else {
                    return Err(fail(
                        "window_not_found",
                        "Fragile point requires its exact unique window",
                    ));
                };
                let x = target["point"]["x"]
                    .as_f64()
                    .filter(|n| n.is_finite())
                    .ok_or_else(|| fail("workflow_invalid", "Invalid fragile point"))?;
                let y = target["point"]["y"]
                    .as_f64()
                    .filter(|n| n.is_finite())
                    .ok_or_else(|| fail("workflow_invalid", "Invalid fragile point"))?;
                if x < 0.0 || y < 0.0 || x >= window.bounds.width || y >= window.bounds.height {
                    return Err(fail(
                        "target_not_found",
                        "Fragile point lies outside the current window",
                    ));
                }
                let point = Some([window.bounds.x + x, window.bounds.y + y]);
                let window_id = Some(window.window_id);
                return Ok(Resolved {
                    observation,
                    element: None,
                    strategy: "fragile_point".into(),
                    cache_state: "none".into(),
                    window_fallback: false,
                    cache: Value::Null,
                    visual_id: None,
                    point,
                    window_id,
                    focus_guard_events,
                });
            }
            match select(&observation, target, cache) {
                Ok((element, strategy, cache_state, window_fallback, cache)) => {
                    return Ok(Resolved {
                        observation,
                        element: Some(element),
                        strategy,
                        cache_state,
                        window_fallback,
                        cache,
                        visual_id: None,
                        point: None,
                        window_id: None,
                        focus_guard_events,
                    });
                }
                Err(error) => {
                    let is_ocr = text(step, "do") == "click" && !text(target, "text").is_empty();
                    let initial_identity = if is_ocr {
                        match self.workflow_ocr_window_inventory(
                            &observation.app,
                            &observation.elements,
                            &observation.windows,
                            !observation.truncated
                                && !observation.truncated_by_time
                                && observation.app_unresponsive.is_none(),
                            &observation.intervention,
                            control,
                        ) {
                            Ok(identity) => Some(identity),
                            Err(error) => {
                                self.observation_store().retire(&observation.observation_id);
                                return Err(error);
                            }
                        }
                    } else {
                        None
                    };
                    let wanted = target["window"]
                        .as_str()
                        .or(target["window"]["title"].as_str())
                        .unwrap_or("");
                    let mut matching = observation
                        .windows
                        .iter()
                        .filter(|window| wanted.is_empty() || window.title == wanted);
                    let first = matching.next();
                    let ambiguous_window = matching.next().is_some();
                    let window_fallback = first.is_none() && observation.windows.len() == 1;
                    let window_id = if ambiguous_window {
                        None
                    } else {
                        first
                            .or_else(|| window_fallback.then(|| &observation.windows[0]))
                            .map(|window| window.window_id)
                    };
                    self.observation_store().retire(&observation.observation_id);
                    if ambiguous_window
                        && text(step, "do") == "click"
                        && !text(target, "text").is_empty()
                    {
                        return Err(fail(
                            "target_ambiguous",
                            "Several windows match the recorded OCR window title; no input was sent",
                        ));
                    }
                    // An OCR text target has no Accessibility selector to wait for; an element
                    // wait needs one (invalid_condition), so such a target goes straight to OCR.
                    let has_ax_selector = ["role", "identifier", "name"]
                        .iter()
                        .any(|key| !text(target, key).is_empty());
                    if !waited
                        && has_ax_selector
                        && error.code() == "target_not_found"
                        && started.elapsed() < Duration::from_millis(timeout)
                    {
                        waited = true;
                        let mut filter = json!({"role":target["role"],"exact":true});
                        if !text(target, "identifier").is_empty() {
                            filter["identifier"] = target["identifier"].clone();
                        } else if !text(target, "name").is_empty() {
                            filter["title"] = target["name"].clone();
                        }
                        let request:EngineRequest=serde_json::from_value(json!({"method":"compatibility_wait","target":{"kind":"query","query":step["app"]},"conditions":[{"kind":"element","state":"appears","match":filter}],"mode":"all","timeoutMs":timeout,"observe":false})).map_err(|_|fail("invalid_condition","Invalid target wait"))?;
                        match self.handle_controlled(request, TraceContext::root(), control.clone())
                        {
                            Ok(response) => {
                                let events = super::super::actions::contract_focus(&response);
                                focus_guard_events.extend(events.clone());
                                focus_sink.extend(events);
                            }
                            Err(e) if e.code() == "wait_timeout" => {}
                            Err(e) => return Err(e),
                        }
                        continue;
                    }
                    if is_ocr {
                        let window_id = window_id.ok_or_else(|| {
                            fail("window_not_found", "The recorded OCR window was not found")
                        })?;
                        let perceived = self.guarded_perceive(
                            PerceptionOptions {
                                search: None,
                                observe: ObserveOptions::bounded(
                                    AppTarget::Query {
                                        query: text(step, "app").into(),
                                    },
                                    2000,
                                    32,
                                ),
                                window_id: Some(window_id),
                                image: ImageOptions::default(),
                                text: Some(TextReadOptions {
                                    level: "fast".into(),
                                    ..Default::default()
                                }),
                                marks: None,
                                include_screenshot: false,
                                capture_authority: false,
                                allow_missing_screenshot: false,
                            },
                            control,
                        )?;
                        let later_identity = self.workflow_ocr_window_inventory(
                            &perceived.observation.app,
                            &perceived.observation.elements,
                            &perceived.observation.windows,
                            !perceived.observation.truncated
                                && !perceived.observation.truncated_by_time
                                && perceived.observation.app_unresponsive.is_none(),
                            &perceived.observation.intervention,
                            control,
                        );
                        let valid = later_identity.and_then(|later| {
                            self.interventions.validate(&observation.intervention)?;
                            let initial = initial_identity
                                .as_ref()
                                .ok_or(EngineError::ElementChanged)?;
                            if later.app.pid != initial.app.pid
                                || later.app.bundle_id != initial.app.bundle_id
                                || later.app.name != initial.app.name
                                || later.executable != initial.executable
                                || later.launched_at != initial.launched_at
                            {
                                return Err(EngineError::ElementChanged);
                            }
                            Ok(())
                        });
                        if let Err(error) = valid {
                            self.observation_store()
                                .retire(&perceived.observation.observation_id);
                            return Err(error);
                        }
                        // A second same-title window may have appeared during the paired read.
                        // Recheck the observation that will actually authorize the OCR action.
                        let mut matching = perceived
                            .observation
                            .windows
                            .iter()
                            .filter(|window| wanted.is_empty() || window.title == wanted);
                        let first = matching.next();
                        let ambiguous_window = matching.next().is_some();
                        let window_fallback =
                            first.is_none() && perceived.observation.windows.len() == 1;
                        let live_window_id = if ambiguous_window {
                            None
                        } else {
                            first
                                .or_else(|| {
                                    window_fallback.then(|| &perceived.observation.windows[0])
                                })
                                .map(|window| window.window_id)
                        };
                        if ambiguous_window || live_window_id != Some(window_id) {
                            self.observation_store()
                                .retire(&perceived.observation.observation_id);
                            return Err(if ambiguous_window {
                                fail(
                                    "target_ambiguous",
                                    "Several windows match the recorded OCR window title; no input was sent",
                                )
                            } else {
                                fail("window_not_found", "The recorded OCR window changed")
                            });
                        }
                        let candidates = perceived
                            .ocr
                            .as_ref()
                            .into_iter()
                            .flat_map(|ocr| &ocr.lines)
                            .filter(|line| line.text == text(target, "text"))
                            .collect::<Vec<_>>();
                        if let [line] = candidates.as_slice() {
                            let visual_id = Some(line.id.clone());
                            let cache_state = if let Some(old) = cache {
                                if text(old, "text") == line.text
                                    && old["windowTitle"] == target["window"]["title"]
                                    && (old["relativeCenter"]["x"].as_f64().unwrap_or(f64::NAN)
                                        - (line.bounds.x + line.bounds.width / 2.0))
                                        .abs()
                                        <= 8.0
                                    && (old["relativeCenter"]["y"].as_f64().unwrap_or(f64::NAN)
                                        - (line.bounds.y + line.bounds.height / 2.0))
                                        .abs()
                                        <= 8.0
                                {
                                    "hit"
                                } else {
                                    "stale"
                                }
                            } else {
                                "none"
                            }
                            .into();
                            let cache = json!({"strategy":"ocr","text":line.text,"windowTitle":target["window"]["title"],"relativeCenter":{"x":line.bounds.x+line.bounds.width/2.0,"y":line.bounds.y+line.bounds.height/2.0},"validatedAt":chrono::Utc::now().to_rfc3339()});
                            return Ok(Resolved {
                                focus_guard_events,
                                observation: perceived.observation,
                                element: None,
                                strategy: "ocr".into(),
                                cache_state,
                                window_fallback,
                                cache,
                                visual_id,
                                point: None,
                                window_id: Some(window_id),
                            });
                        }
                        self.observation_store()
                            .retire(&perceived.observation.observation_id);
                        if candidates.len() > 1 {
                            return Err(fail(
                                "target_ambiguous",
                                "Several OCR lines match the recorded text",
                            ));
                        }
                    }
                    return Err(error);
                }
            }
        }
    }
}
