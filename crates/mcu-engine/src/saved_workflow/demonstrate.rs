use super::{fail, flag, number, recorder, storage, text};
use crate::*;
use serde_json::{Value, json};
#[cfg(target_os = "macos")]
#[path = "demonstrate_native.rs"]
mod native_demo;
#[cfg(target_os = "macos")]
mod support;
#[cfg(target_os = "macos")]
use support::{
    flush_edits, merge_repeated_secret_edits, push_edit, record_window_changes, stamp_steps,
    sweep_inputs,
};
#[cfg(target_os = "macos")]
struct Edit {
    step: Value,
    value: String,
    last: Instant,
    order: u64,
}
impl LocalEngine {
    pub(super) fn demonstrate_workflow(
        &self,
        name: &str,
        args: &Value,
        control: &RequestControl,
    ) -> Result<Value, EngineError> {
        self.workflow_require_idle(control)?;
        storage::check_name(name)?;
        if !flag(args, "overwrite", false) {
            match storage::load(name) {
                Ok(_) => return Err(fail("workflow_exists", "Workflow already exists")),
                Err(e) if e.code() == "workflow_not_found" => {}
                Err(e) => return Err(e),
            }
        }
        #[cfg(not(target_os = "macos"))]
        {
            let _ = (args, control);
            Err(EngineError::UnsupportedPlatform)
        }
        #[cfg(target_os = "macos")]
        {
            let app = text(args, "app");
            if app.is_empty() {
                return Err(fail("invalid_input", "demonstrate requires one app"));
            }
            if ["title", "explanation"]
                .iter()
                .any(|key| text(args, key).chars().count() > 2000)
            {
                return Err(fail(
                    "invalid_teach_step",
                    "Demonstration title and explanation must be at most 2000 characters",
                ));
            }
            let observation = self.guarded_observe(
                ObserveOptions::bounded(AppTarget::Query { query: app.into() }, 2000, 32),
                control,
            )?;
            let window = observation
                .windows
                .iter()
                .find(|w| w.on_screen)
                .ok_or_else(|| {
                    fail(
                        "window_not_found",
                        "The app has no visible window to demonstrate in",
                    )
                })?;
            let anchor = ElementFrame {
                x: window.bounds.x,
                y: window.bounds.y,
                width: window.bounds.width,
                height: window.bounds.height,
            };
            let window_id = Some(window.window_id);
            self.require_operator(control, &observation.app)?;
            let started = Instant::now();
            let monitor = native_demo::start(observation.app.pid)?; // Both sources before any panel.
            let id = Uuid::new_v4().to_string();
            let shown = self.show_teach_panel(
                TeachPanelRequest {
                    id: id.clone(),
                    session_id: control.session_id().into(),
                    app_pid: observation.app.pid,
                    anchor,
                    window_id,
                    highlight: false,
                    title: args["title"]
                        .as_str()
                        .map(str::to_owned)
                        .unwrap_or_else(|| format!("Show me in {}", observation.app.name)),
                    explanation: args["explanation"]
                        .as_str()
                        .filter(|s| !s.trim().is_empty())
                        .map(str::to_owned)
                        .unwrap_or_else(|| {
                            format!("Recording your steps in {}", observation.app.name)
                        }),
                    next_preview: "Done compiles your steps for review. Cancel discards them."
                        .into(),
                    step: String::new(),
                    next_label: "Done".into(),
                    exit_label: "Cancel".into(),
                    timeout_ms: number(args, "timeoutMs", 600000).clamp(1000, 3600000),
                    kind: "demonstration".into(),
                },
                control,
            )?;
            let demonstration_id = text(args, "_demonstrationId");
            if !demonstration_id.is_empty() {
                self.demo_started(
                    demonstration_id,
                    control,
                    &shown,
                    &observation.app,
                    monitor.registrations,
                );
            }
            let cleanup = crate::teach::PanelCleanup {
                engine: self,
                id: &id,
                session: control.session_id(),
            };
            let mut previous = observation;
            let mut steps = Vec::new();
            let mut notes = Vec::new();
            let mut edits: HashMap<u64, Edit> = HashMap::new();
            let mut order = 0;
            let mut seen_events = 0usize;
            let mut last_click: Option<(usize, Instant)> = None;
            let mut last_read = Instant::now();
            let status = loop {
                if !demonstration_id.is_empty()
                    && !self.demo_driver_alive(demonstration_id, control.session_id())
                {
                    break "abandoned";
                }
                if let Err(error) = control
                    .check_before_dispatch()
                    .and_then(|()| self.require_operator(control, &previous.app))
                {
                    break if error.code() == "operator_paused" {
                        "operator_paused"
                    } else if error.code() == "app_stopped_by_user" {
                        "app_stopped_by_user"
                    } else {
                        "cancelled"
                    };
                }
                if !native::applications()?
                    .running
                    .iter()
                    .any(|a| a.pid == previous.app.pid)
                {
                    break "app_terminated";
                }
                let answer = self.poll_teach_panel(&id, control.session_id())?;
                let events = monitor.receiver.try_iter().collect::<Vec<_>>();
                seen_events += events.len();
                if events.is_empty()
                    && last_read.elapsed() < Duration::from_millis(200)
                    && answer["state"] == "waiting"
                {
                    std::thread::sleep(Duration::from_millis(30));
                    continue;
                }
                let current = match self.guarded_observe(
                    ObserveOptions::bounded(
                        AppTarget::Pid {
                            pid: previous.app.pid,
                        },
                        2000,
                        32,
                    ),
                    control,
                ) {
                    Ok(o) => o,
                    Err(error) if error.code() == "application_not_found" => break "app_terminated",
                    Err(error) => return Err(error),
                };
                last_read = Instant::now();
                sweep_inputs(&previous, &current, &events, app, &mut edits, &mut order);
                for event in events {
                    match event {
                        native_demo::Event::Gap => {
                            if notes.len() < 50 && !notes.iter().any(|n| n == "event_tap_gap") {
                                notes.push("event_tap_gap".into());
                            }
                        }
                        native_demo::Event::Notification {
                            identity,
                            name,
                            menu_path,
                        } => {
                            if name == "AXFocusedUIElementChanged" {
                                flush_edits(&mut edits, &mut steps, Some(identity));
                            }
                            if name == "AXMenuItemSelected" {
                                if let Some(path) = menu_path.filter(|p| !p.is_empty()) {
                                    flush_edits(&mut edits, &mut steps, None);
                                    if steps.len() < 500 {
                                        steps.push(json!({"do":"menu","app":app,"menuPath":path}));
                                    }
                                    continue;
                                }
                                if let Some(row) = current
                                    .elements
                                    .iter()
                                    .find(|r| r.identity_hash == identity)
                                {
                                    let mut path = Vec::new();
                                    let mut item = Some(row);
                                    for _ in 0..30 {
                                        let Some(r) = item else {
                                            break;
                                        };
                                        if matches!(
                                            r.role.as_deref(),
                                            Some("AXMenuItem" | "AXMenuBarItem")
                                        ) && !super::resolve::name(r).is_empty()
                                        {
                                            path.push(super::resolve::name(r).to_owned());
                                        }
                                        item = r.parent_id.as_ref().and_then(|id| {
                                            current.elements.iter().find(|r| &r.id == id)
                                        });
                                    }
                                    path.reverse();
                                    if !path.is_empty() {
                                        flush_edits(&mut edits, &mut steps, None);
                                        steps.push(json!({"do":"menu","app":app,"menuPath":path}));
                                    }
                                }
                            }
                        }
                        native_demo::Event::Click {
                            x,
                            y,
                            button,
                            count,
                        } => {
                            flush_edits(&mut edits, &mut steps, None);
                            let row = current
                                .elements
                                .iter()
                                .filter(|r| {
                                    r.frame.is_some_and(|f| {
                                        x >= f.x
                                            && y >= f.y
                                            && x <= f.x + f.width
                                            && y <= f.y + f.height
                                    })
                                })
                                .max_by_key(|r| r.depth);
                            if row.is_some_and(|r| {
                                matches!(
                                    r.role.as_deref(),
                                    Some("AXMenuItem" | "AXMenuBarItem" | "AXMenu")
                                )
                            }) {
                                continue;
                            }
                            let mut target = row
                                .map(|r| recorder::target(&current.elements, r))
                                .unwrap_or(Value::Null);
                            if target.is_null()
                                || text(&target, "role").is_empty()
                                || super::resolve::name(row.expect("non-null target came from row"))
                                    .is_empty()
                            {
                                let window = current.windows.iter().find(|w| {
                                    x >= w.bounds.x
                                        && y >= w.bounds.y
                                        && x <= w.bounds.x + w.bounds.width
                                        && y <= w.bounds.y + w.bounds.height
                                });
                                if let Some(window) = window {
                                    target = json!({"window":{"title":window.title},"fragile":true,"point":{"x":x-window.bounds.x,"y":y-window.bounds.y}});
                                    if notes.len() < 50 {
                                        notes.push("Custom-drawn click retained as a fragile window-relative point".into());
                                    }
                                } else {
                                    continue;
                                }
                            }
                            if steps.len() < 500 {
                                steps.push(json!({"do":"click","app":app,"target":target,"button":button,"count":count}));
                                last_click = Some((steps.len() - 1, Instant::now()));
                            }
                        }
                    }
                }
                record_window_changes(&previous, &current, &mut steps, last_click);
                for row in &current.elements {
                    if row.secure {
                        continue;
                    }
                    let Some(old) = previous
                        .elements
                        .iter()
                        .find(|r| r.identity_hash == row.identity_hash)
                    else {
                        continue;
                    };
                    if row.value == old.value {
                        continue;
                    }
                    let value = row.value.clone().unwrap_or_default();
                    if matches!(
                        row.role.as_deref(),
                        Some("AXTextField" | "AXTextArea" | "AXComboBox" | "AXSearchField")
                    ) {
                        continue;
                    } else if let Some((index, at)) =
                        last_click.filter(|(_, at)| at.elapsed() < Duration::from_millis(1500))
                    {
                        let _ = at;
                        let step = &mut steps[index];
                        if row.identifier.is_some()
                            && row.identifier.as_deref() == step["target"]["identifier"].as_str()
                        {
                            step["expect"]["target"] = json!({"value":value});
                            if step["expect"]["conditions"].is_null() {
                                step["expect"]["conditions"] = json!([]);
                            }
                        } else {
                            let condition = json!({"kind":"element","state":"appears","match":{"role":row.role,"identifier":row.identifier,"value":value,"exact":true}});
                            if !step["expect"].is_object() {
                                step["expect"] = json!({"conditions":[]});
                            }
                            let conditions =
                                step["expect"]["conditions"].as_array_mut().expect("array");
                            if conditions.len() < 8 {
                                conditions.push(condition);
                            }
                        }
                    }
                }
                let due = edits
                    .iter()
                    .filter(|(_, e)| e.last.elapsed() >= Duration::from_millis(1500))
                    .map(|(id, _)| *id)
                    .collect::<Vec<_>>();
                for key in due {
                    if let Some(edit) = edits.remove(&key) {
                        push_edit(edit, &mut steps);
                    }
                }
                stamp_steps(&mut steps, started);
                if !demonstration_id.is_empty() {
                    self.demo_progress(demonstration_id, control.session_id(), steps.len());
                }
                self.observation_store().retire(&previous.observation_id);
                previous = current;
                if steps.len() >= 500 {
                    notes.push("Demonstration reached the 500 step limit".into());
                    break "event_limit";
                }
                if answer["state"] != "waiting" {
                    break match answer["state"].as_str() {
                        Some("next") => "completed",
                        Some("exit") => "cancelled",
                        Some("timeout") => "timeout",
                        _ => "cancelled",
                    };
                }
            };
            flush_edits(&mut edits, &mut steps, None);
            self.observation_store().retire(&previous.observation_id);
            drop(monitor);
            drop(cleanup);
            if status == "cancelled" {
                return Ok(
                    json!({"status":status,"state":status,"discarded":true,"name":name,"steps":0,"shown":shown,"events":0,"message":"The user cancelled; nothing was kept."}),
                );
            }
            stamp_steps(&mut steps, started);
            // After the loop: `last_click` indexes are no longer used. Before compiling, so step
            // IDs, parameters and legacy events all describe the merged list.
            let merged_secret_edits = merge_repeated_secret_edits(&mut steps);
            let events = if demonstration_id.is_empty() {
                None
            } else {
                Some(super::demonstration_control::legacy_events(
                    &steps,
                    &previous.app,
                ))
            };
            let workflow = recorder::finalize(name, steps, args, "demonstration", notes)?;
            let save = flag(args, "save", true)
                && status == "completed"
                && !workflow["steps"].as_array().is_none_or(Vec::is_empty);
            let saved = if save {
                storage::save(&workflow, flag(args, "overwrite", false))?
            } else {
                json!({"source":serde_json::to_string_pretty(&workflow).unwrap_or_default()})
            };
            let mut output = recorder::compiled(&workflow, &saved);
            output["status"] = json!(status);
            output["state"] = json!(if status == "completed" {
                "done"
            } else {
                status
            });
            output["events"] = json!(seen_events);
            output["mergedSecretEdits"] = json!(merged_secret_edits);
            output["saved"] = json!(save);
            output["shown"] = shown;
            if let Some(events) = events {
                output["demonstrationEvents"] = json!(events);
            }
            Ok(output)
        }
    }
}
