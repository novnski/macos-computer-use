use super::*;
impl LocalEngine {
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
                    let window_id = observation
                        .windows
                        .iter()
                        .find(|w| target["window"]["title"].as_str() == Some(w.title.as_str()))
                        .or_else(|| {
                            (observation.windows.len() == 1).then(|| &observation.windows[0])
                        })
                        .map(|w| w.window_id);
                    self.observation_store().retire(&observation.observation_id);
                    if !waited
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
                    if text(step, "do") == "click" && !text(target, "text").is_empty() {
                        let perceived = self.guarded_perceive(
                            PerceptionOptions {
                                observe: ObserveOptions::bounded(
                                    AppTarget::Query {
                                        query: text(step, "app").into(),
                                    },
                                    2000,
                                    32,
                                ),
                                window_id,
                                focus_guard_events,
                                image: ImageOptions::default(),
                                text: Some(TextReadOptions {
                                    level: "fast".into(),
                                    ..Default::default()
                                }),
                                marks: None,
                                include_screenshot: false,
                                capture_authority: false,
                            },
                            control,
                        )?;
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
                                observation: perceived.observation,
                                element: None,
                                strategy: "ocr".into(),
                                cache_state,
                                window_fallback: false,
                                cache,
                                visual_id,
                                point: None,
                                window_id,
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
