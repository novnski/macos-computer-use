//! Native asynchronous start/poll/stop bridge; ownership survives disconnect until cleanup ends.
use super::{fail, flag, number, text};
use crate::*;
use serde_json::{Value, json};
pub(super) struct DemoRun {
    session: String,
    control: RequestControl,
    started: Instant,
    startup: Option<Value>,
    result: Option<Value>,
    error: Option<(String, String)>,
    events: usize,
    abandoned: bool,
    last_poll: Instant,
}
impl LocalEngine {
    pub(super) fn demo_has_ownership_for_session(&self, session: &str) -> bool {
        self.workflows
            .demonstrations
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .values()
            .any(|r| r.session == session && r.result.is_none() && r.error.is_none())
    }
    pub(super) fn demo_driver_alive(&self, id: &str, session: &str) -> bool {
        self.workflows
            .demonstrations
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .get(id)
            .is_some_and(|r| {
                r.session == session
                    && (r.startup.is_none() || r.last_poll.elapsed() <= Duration::from_secs(5))
            })
    }
    pub(super) fn demo_has_ownership(&self) -> bool {
        self.workflows
            .demonstrations
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .values()
            .any(|r| r.result.is_none() && r.error.is_none())
    }
    pub(super) fn demo_disconnect(&self, session: &str) {
        let mut runs = self
            .workflows
            .demonstrations
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        for run in runs.values_mut().filter(|r| r.session == session) {
            run.abandoned = true;
            run.control.cancel();
        }
        runs.retain(|_, r| !r.abandoned || r.result.is_none() && r.error.is_none());
    }
    pub(super) fn demo_started(
        &self,
        id: &str,
        control: &RequestControl,
        shown: &Value,
        app: &RunningApplication,
        registrations: usize,
    ) {
        let mut runs = self
            .workflows
            .demonstrations
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some(run) = runs
            .get_mut(id)
            .filter(|r| r.session == control.session_id())
        {
            run.startup = Some(
                json!({"demonstrationId":id,"app":app,"panel":shown,"registrations":registrations,"sources":["accessibilityNotifications","mouseButtonsOnly"],"keystrokesRecorded":false}),
            );
            run.last_poll = Instant::now();
        }
    }
    pub(super) fn demo_progress(&self, id: &str, session: &str, count: usize) {
        if let Some(run) = self
            .workflows
            .demonstrations
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .get_mut(id)
            .filter(|r| r.session == session)
        {
            run.events = count;
        }
    }
    pub(crate) fn demonstration_control(
        &self,
        args: Value,
        control: &RequestControl,
    ) -> Result<Value, EngineError> {
        match text(&args, "action") {
            "start" => {
                self.workflow_require_idle(control)?;
                if text(&args, "app").is_empty() {
                    return Err(fail("invalid_input", "Demonstration requires one app"));
                }
                let id = Uuid::new_v4().to_string();
                let demo_control = control.detached_for_session();
                {
                    let mut runs = self
                        .workflows
                        .demonstrations
                        .lock()
                        .unwrap_or_else(std::sync::PoisonError::into_inner);
                    if runs.values().any(|r| r.session == control.session_id()) {
                        return Err(fail(
                            "demonstration_active",
                            "This session already owns a demonstration",
                        ));
                    }
                    if runs.len() >= 64 {
                        return Err(fail(
                            "demonstration_active",
                            "Too many demonstrations are retained",
                        ));
                    }
                    runs.insert(
                        id.clone(),
                        DemoRun {
                            session: control.session_id().into(),
                            control: demo_control.clone(),
                            started: Instant::now(),
                            startup: None,
                            result: None,
                            error: None,
                            events: 0,
                            abandoned: false,
                            last_poll: Instant::now(),
                        },
                    );
                }
                let engine = self.clone();
                let run_id = id.clone();
                let session = control.session_id().to_owned();
                let mut input = args.clone();
                input["save"] = json!(false);
                input["keepValues"] = json!(true);
                input["_demonstrationId"] = json!(id);
                let thread = std::thread::Builder::new()
                    .name("workflow-demonstration-session".into())
                    .spawn(move || {
                        let result = engine.demonstrate_workflow(
                            &format!("demo-{run_id}"),
                            &input,
                            &demo_control,
                        );
                        let mut runs = engine
                            .workflows
                            .demonstrations
                            .lock()
                            .unwrap_or_else(std::sync::PoisonError::into_inner);
                        if let Some(run) = runs.get_mut(&run_id) {
                            match result {
                                Ok(result) => run.result = Some(result),
                                Err(error) => {
                                    run.error = Some((error.code().into(), error.to_string()))
                                }
                            }
                            if run.abandoned {
                                runs.remove(&run_id);
                            }
                        }
                        drop(runs);
                        engine.refresh_presentation();
                        engine.session_cleanup_changed(demo_control.session_id());
                    });
                if thread.is_err() {
                    self.workflows
                        .demonstrations
                        .lock()
                        .unwrap_or_else(std::sync::PoisonError::into_inner)
                        .remove(&id);
                    return Err(fail(
                        "demonstration_unavailable",
                        "Cannot start the demonstration collector",
                    ));
                }
                let started = Instant::now();
                loop {
                    if let Err(error) = control.check_before_dispatch() {
                        self.demo_disconnect(&session);
                        return Err(error);
                    }
                    let state = {
                        let runs = self
                            .workflows
                            .demonstrations
                            .lock()
                            .unwrap_or_else(std::sync::PoisonError::into_inner);
                        let run = runs.get(&id).ok_or_else(|| {
                            fail(
                                "demonstration_not_found",
                                "Demonstration ended before startup",
                            )
                        })?;
                        (run.startup.clone(), run.error.clone())
                    };
                    if let Some(startup) = state.0 {
                        return Ok(startup);
                    }
                    if let Some((code, message)) = state.1 {
                        self.workflows
                            .demonstrations
                            .lock()
                            .unwrap_or_else(std::sync::PoisonError::into_inner)
                            .remove(&id);
                        return Err(fail(&code, &message));
                    }
                    if started.elapsed() > Duration::from_secs(15) {
                        self.demo_disconnect(&session);
                        return Err(fail(
                            "demonstration_unavailable",
                            "The native collector did not acknowledge startup",
                        ));
                    }
                    std::thread::sleep(Duration::from_millis(15));
                }
            }
            "poll" | "stop" => {
                let id = text(&args, "demonstrationId");
                let stop = text(&args, "action") == "stop";
                if stop {
                    let panel = {
                        let runs = self
                            .workflows
                            .demonstrations
                            .lock()
                            .unwrap_or_else(std::sync::PoisonError::into_inner);
                        let run = runs
                            .get(id)
                            .filter(|r| r.session == control.session_id())
                            .ok_or_else(|| {
                                fail(
                                    "demonstration_not_found",
                                    "No demonstration has that id in this session",
                                )
                            })?;
                        run.startup
                            .as_ref()
                            .and_then(|v| v["panel"]["teachId"].as_str())
                            .map(str::to_owned)
                    };
                    if let Some(panel) = panel {
                        self.answer_teach_panel(
                            &panel,
                            control.session_id(),
                            if flag(&args, "cancel", false) {
                                "exit"
                            } else {
                                "next"
                            },
                        );
                    }
                }
                let started = Instant::now();
                loop {
                    control.check_before_dispatch()?;
                    let mut runs = self
                        .workflows
                        .demonstrations
                        .lock()
                        .unwrap_or_else(std::sync::PoisonError::into_inner);
                    let run = runs
                        .get_mut(id)
                        .filter(|r| r.session == control.session_id())
                        .ok_or_else(|| {
                            fail(
                                "demonstration_not_found",
                                "No demonstration has that id in this session",
                            )
                        })?;
                    run.last_poll = Instant::now();
                    if let Some((code, message)) = &run.error {
                        let error = fail(code, message);
                        if stop {
                            runs.remove(id);
                        }
                        return Err(error);
                    }
                    let status = run
                        .result
                        .as_ref()
                        .and_then(|r| r["status"].as_str())
                        .unwrap_or("recording");
                    let state = if status == "completed" {
                        "done"
                    } else {
                        status
                    };
                    if !stop {
                        return Ok(
                            json!({"demonstrationId":id,"state":state,"events":run.result.as_ref().and_then(|r|r["demonstrationEvents"].as_array()).map_or(run.events,Vec::len),"elapsedMs":run.started.elapsed().as_millis() as u64}),
                        );
                    }
                    if let Some(result) = run.result.as_ref() {
                        let output = json!({"demonstrationId":id,"state":state,"app":run.startup.as_ref().map(|v|&v["app"]),"events":if state=="cancelled"{json!([])}else{result["demonstrationEvents"].clone()},"notes":result["notes"],"elapsedMs":run.started.elapsed().as_millis() as u64,"registrations":run.startup.as_ref().map(|v|&v["registrations"])});
                        runs.remove(id);
                        return Ok(output);
                    }
                    drop(runs);
                    if started.elapsed() > Duration::from_secs(15) {
                        return Err(fail(
                            "demonstration_busy",
                            "The collector is still completing native cleanup",
                        ));
                    }
                    std::thread::sleep(Duration::from_millis(20));
                }
            }
            _ => Err(fail("invalid_input", "Unknown demonstration action")),
        }
    }
}
pub(super) fn legacy_events(steps: &[Value], app: &RunningApplication) -> Vec<Value> {
    let mut events = Vec::new();
    for step in steps {
        let at = number(step, "_t", 0);
        let target = &step["target"];
        let described = json!({"found":true,"app":app,"element":target,"window":target["window"],"path":target["path"],"indexPath":target["path"].as_array().map(|p|{let mut path=p.iter().map(|l|l["index"].clone()).collect::<Vec<_>>();path.push(target["index"].clone());path})});
        let primary = match text(step, "do") {
            "click" => {
                json!({"kind":"click","t":at,"target":described,"relativePoint":target["point"],"button":step["button"],"count":step["count"]})
            }
            "set_value" => {
                json!({"kind":"input","t":at,"target":described,"value":step["value"],"secret":step["secret"]})
            }
            "menu" => json!({"kind":"menu","t":at,"path":step["menuPath"]}),
            _ => continue,
        };
        events.push(primary);
        if let Some(value) = step["expect"]["target"]["value"].as_str() {
            events.push(json!({"kind":"change","t":at,"target":described,"value":value}));
        }
        for condition in step["expect"]["conditions"]
            .as_array()
            .into_iter()
            .flatten()
        {
            if text(condition, "kind") == "element" {
                events.push(json!({"kind":"change","t":at,"target":{"found":true,"app":app,"element":condition["match"],"window":target["window"]},"value":condition["match"]["value"]}));
            } else if text(condition, "kind") == "window" {
                events.push(json!({"kind":"window","t":at,"window":{"title":condition["title"]}}));
            }
        }
    }
    events
}
