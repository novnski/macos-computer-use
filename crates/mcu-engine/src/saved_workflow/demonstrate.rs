use super::{fail, flag, number, recorder, storage, text};
use crate::*;
use serde_json::{Value, json};
#[cfg(target_os = "macos")]
#[path = "demonstrate_native.rs"]
mod native_demo;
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
            let (observation, anchor, window_id, _, _) =
                self.teach_anchor(app, &Value::Null, control)?;
            self.require_operator(control, &observation.app)?;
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
                    title: format!("Show me in {}", observation.app.name),
                    explanation: format!("Recording your steps in {}", observation.app.name),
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
            let mut last_click: Option<(usize, Instant)> = None;
            let mut last_read = Instant::now();
            let status = loop {
                if let Err(error) = control
                    .check_before_dispatch()
                    .and_then(|()| self.require_operator(control, &previous.app))
                {
                    break if error.code() == "operator_paused" {
                        "paused"
                    } else if error.code() == "app_stopped_by_user" {
                        "stopped"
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
                    Err(error) if error.code() == "app_not_found" => break "app_terminated",
                    Err(error) => return Err(error),
                };
                last_read = Instant::now();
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
                            if name == "AXValueChanged"
                                && current
                                    .elements
                                    .iter()
                                    .any(|r| r.identity_hash == identity && r.secure)
                            {
                                let row = current
                                    .elements
                                    .iter()
                                    .find(|r| r.identity_hash == identity)
                                    .expect("found");
                                edits.entry(identity).or_insert_with(||{order+=1;Edit{step:json!({"do":"set_value","app":app,"target":recorder::target(&current.elements,row),"secret":true}),value:String::new(),last:Instant::now(),order}}).last=Instant::now();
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
                        let edit=edits.entry(row.identity_hash).or_insert_with(||{order+=1;Edit{step:json!({"do":"set_value","app":app,"target":recorder::target(&current.elements,row)}),value:value.clone(),last:Instant::now(),order}});
                        edit.value = value;
                        edit.last = Instant::now();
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
            if !["completed", "app_terminated", "event_limit"].contains(&status) {
                return Ok(
                    json!({"status":status,"discarded":true,"name":name,"steps":0,"shown":shown}),
                );
            }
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
            output["saved"] = json!(save);
            output["shown"] = shown;
            Ok(output)
        }
    }
}
#[cfg(target_os = "macos")]
fn push_edit(mut edit: Edit, steps: &mut Vec<Value>) {
    if steps.len() >= 500 {
        return;
    }
    if !flag(&edit.step, "secret", false) {
        edit.step["value"] = json!(edit.value);
    }
    steps.push(edit.step);
}
#[cfg(target_os = "macos")]
fn flush_edits(edits: &mut HashMap<u64, Edit>, steps: &mut Vec<Value>, keep: Option<u64>) {
    let ids = edits
        .keys()
        .copied()
        .filter(|id| Some(*id) != keep)
        .collect::<Vec<_>>();
    let mut ready = ids
        .into_iter()
        .filter_map(|id| edits.remove(&id))
        .collect::<Vec<_>>();
    ready.sort_by_key(|e| e.order);
    for edit in ready {
        push_edit(edit, steps);
    }
}
