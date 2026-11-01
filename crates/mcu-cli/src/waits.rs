use crate::{Failure, Result, arguments::Arguments, direct, runtime::Worker};
use mcu_engine::{CaptureOptions, EngineRequest, EngineResponse};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeSet,
    time::{Duration, Instant},
};

pub struct WaitPlan<'a> {
    app: Option<&'a str>,
    timeout: u64,
    quiet: u64,
    conditions: Vec<Value>,
}

pub fn prepare(args: &Arguments) -> Result<WaitPlan<'_>> {
    if args.flag("element") {
        return Err(Failure::usage(
            "--element IDs cannot be reused across CLI connections",
        ));
    }
    if args.text("label").is_some() {
        return Err(Failure::usage(
            "wait matches --title or --description, not --label",
        ));
    }
    let app = args.positional.first().map(String::as_str);
    let timeout = args.number("timeout")?;
    let quiet = args.number("quiet")?;
    let mut conditions: Vec<Value> = args
        .options
        .get("condition")
        .into_iter()
        .flatten()
        .map(|value| {
            serde_json::from_str(value)
                .map_err(|error| Failure::usage(format!("Invalid --condition JSON: {error}")))
        })
        .collect::<Result<_>>()?;
    for state in ["appears", "disappears", "enabled", "focused"] {
        if args.flag(state) {
            if !["role", "title", "description", "value"]
                .iter()
                .any(|key| args.text(key).is_some())
            {
                return Err(Failure::usage(format!(
                    "--{state} needs --role, --title, --description or --value"
                )));
            }
            let mut selector = serde_json::Map::new();
            for key in ["role", "title", "description", "value"] {
                if let Some(value) = args.text(key) {
                    selector.insert(key.into(), json!(value));
                }
            }
            selector.insert("exact".into(), json!(args.flag("exact")));
            conditions.push(json!({"kind":"element","state":state,"match":selector}));
        }
    }
    for event in ["created", "closed"] {
        if args.flag(&format!("window-{event}")) {
            conditions.push(json!({"kind":"window","event":event,"type":args.text("type").unwrap_or("any"),"title":args.text("title")}));
        }
    }
    if let Some(bundle) = args.text("launched") {
        conditions.push(json!({"kind":"app","event":"launched","bundleId":bundle}));
    }
    if args.flag("terminated") {
        conditions.push(json!({"kind":"app","event":"terminated","bundleId":args.text("bundle").or_else(||args.positional.get(1).map(String::as_str))}));
    }
    if args.flag("settle") {
        conditions.push(json!({"kind":"visualSettle","quietMs":quiet}));
    }
    if let Some(path) = args.text("file") {
        conditions.push(json!({"kind":"file","path":path,"state":if args.flag("stable"){"stable"}else{"exists"}}));
    }
    if conditions.is_empty() {
        return Err(Failure::usage("wait needs at least one condition"));
    }
    for condition in &conditions {
        let kind = condition["kind"].as_str().unwrap_or("");
        if !["element", "window", "app", "visualSettle", "file"].contains(&kind) {
            return Err(Failure::usage(format!("Unsupported wait condition {kind}")));
        }
        if ["element", "window", "visualSettle"].contains(&kind) && app.is_none() {
            return Err(Failure::usage("UI waits require an app"));
        }
        if kind == "element"
            && !matches!(
                condition["state"].as_str(),
                Some("appears" | "disappears" | "enabled" | "focused")
            )
        {
            return Err(Failure::usage("Unknown element wait state"));
        }
        if kind == "element"
            && !condition["match"].as_object().is_some_and(|selector| {
                ["role", "title", "description", "value"]
                    .iter()
                    .any(|key| selector.get(*key).is_some_and(Value::is_string))
            })
        {
            return Err(Failure::usage(
                "Element wait needs a nonempty attribute selector",
            ));
        }
        if kind == "window" && !matches!(condition["event"].as_str(), Some("created" | "closed")) {
            return Err(Failure::usage("Unknown window event"));
        }
        if kind == "window"
            && condition["type"]
                .as_str()
                .is_some_and(|kind| !["any", "window", "sheet", "dialog"].contains(&kind))
        {
            return Err(Failure::usage("Unknown window type"));
        }
        if kind == "app" && !matches!(condition["event"].as_str(), Some("launched" | "terminated"))
        {
            return Err(Failure::usage("Unknown app event"));
        }
        if kind == "file"
            && condition["state"]
                .as_str()
                .is_some_and(|state| !["exists", "stable"].contains(&state))
        {
            return Err(Failure::usage("Unknown file wait state"));
        }
    }
    Ok(WaitPlan {
        app,
        timeout,
        quiet,
        conditions,
    })
}

pub fn run(worker: &Worker, args: &Arguments, plan: WaitPlan<'_>) -> Result<Value> {
    let WaitPlan {
        app,
        timeout,
        quiet,
        conditions,
    } = plan;
    if !args.options.contains_key("condition")
        && conditions
            .iter()
            .all(|condition| condition["kind"] == "element")
    {
        // The shared wait owner performs passive reads. Publishing an observation on every
        // poll would retire a concurrent client's fresh action authority for this same app.
        let mut selectors = conditions.clone();
        for condition in &mut selectors {
            let role = condition["match"]["role"].as_str().map(direct::role_name);
            if let Some(role) = role {
                condition["match"]["role"] = json!(role);
            }
        }
        let request: EngineRequest = serde_json::from_value(json!({
            "method": "compatibility_wait",
            "target": app.map(direct::target),
            "conditions": selectors,
            "mode": if args.flag("all") { "all" } else { "any" },
            "timeoutMs": timeout,
            "recheckMs": 75,
            "observe": false,
            "limit": args.number("limit")?,
            "depth": args.number("depth")?,
        }))?;
        let result = worker.value(request, false)?;
        if result["matched"] == true {
            return Ok(result);
        }
        return Err(Failure::new(
            "wait_timeout",
            format!("No matching condition within {timeout} ms"),
            1,
        ));
    }
    let started = Instant::now();
    let mut baseline_windows = None;
    let mut baseline_rows = std::collections::BTreeMap::new();
    let mut last_pixels = None;
    let mut quiet_since = Instant::now();
    let mut file_samples = std::collections::BTreeMap::new();
    let mut checks = 0;
    loop {
        checks += 1;
        let observation = if conditions.iter().any(|condition| {
            matches!(
                condition["kind"].as_str(),
                Some("element" | "window" | "visualSettle")
            )
        }) {
            Some(direct::observe(worker, app.unwrap_or(""), args)?)
        } else {
            None
        };
        let apps = if conditions
            .iter()
            .any(|condition| condition["kind"] == "app")
        {
            worker.value(EngineRequest::Applications, false)?
        } else {
            Value::Null
        };
        let rows: std::collections::BTreeMap<_, _> = observation
            .as_ref()
            .map(|obs| {
                obs.windows
                    .iter()
                    .filter_map(|window| {
                        serde_json::to_value(window).ok().map(|mut value| {
                            let root = direct::window_root(obs, window).ok();
                            value["kind"] = json!(match root {
                                Some(element) if element.role.as_deref() == Some("AXSheet") =>
                                    "sheet",
                                Some(element) if element.subrole.as_deref() == Some("AXDialog") =>
                                    "dialog",
                                Some(_) => "window",
                                None => "unknown",
                            });
                            (window.window_id.to_string(), value)
                        })
                    })
                    .collect()
            })
            .unwrap_or_default();
        let windows: BTreeSet<_> = rows.keys().cloned().collect();
        if baseline_windows.is_none() {
            baseline_rows = rows.clone();
        }
        let initial = baseline_windows.get_or_insert_with(|| windows.clone());
        if conditions
            .iter()
            .any(|condition| condition["kind"] == "visualSettle")
        {
            let capture = worker.request(
                EngineRequest::Capture(CaptureOptions {
                    target: direct::target(app.unwrap_or("")),
                    window_id: None,
                }),
                false,
            )?;
            let EngineResponse::Capture(capture) = capture else {
                return Err(Failure::new(
                    "worker_protocol_error",
                    "Visual settle returned no capture",
                    1,
                ));
            };
            let pixels = Sha256::digest(&capture.png);
            if last_pixels.as_ref() != Some(&pixels) {
                quiet_since = Instant::now();
                last_pixels = Some(pixels);
            }
        }
        let mut matched = Vec::new();
        for (index, condition) in conditions.iter().enumerate() {
            let met = match condition["kind"].as_str().unwrap_or("") {
                "element" => {
                    let mut selector_args = Arguments {
                        command: "wait".into(),
                        positional: vec![],
                        options: Default::default(),
                    };
                    if let Some(selector) = condition["match"].as_object() {
                        for (key, value) in selector {
                            if let Some(text) = value.as_str() {
                                selector_args.options.insert(key.clone(), vec![text.into()]);
                            } else if key == "exact" && value == true {
                                selector_args.options.insert(key.clone(), vec![]);
                            }
                        }
                    }
                    let found: Vec<_> = observation
                        .as_ref()
                        .into_iter()
                        .flat_map(|obs| &obs.elements)
                        .filter(|element| direct::matches(element, &selector_args))
                        .collect();
                    match condition["state"].as_str() {
                        Some("disappears") => found.is_empty(),
                        Some("enabled") => found.iter().any(|e| e.enabled == Some(true)),
                        Some("focused") => found.iter().any(|e| e.focused == Some(true)),
                        _ => !found.is_empty(),
                    }
                }
                "window" => {
                    let changed = if condition["event"] == "closed" {
                        initial.difference(&windows).collect::<Vec<_>>()
                    } else {
                        windows.difference(initial).collect::<Vec<_>>()
                    };
                    changed.iter().any(|id| {
                        let window = if condition["event"] == "closed" {
                            baseline_rows.get(*id)
                        } else {
                            rows.get(*id)
                        }
                        .unwrap_or(&Value::Null);
                        condition["title"].as_str().is_none_or(|title| {
                            window["title"]
                                .as_str()
                                .is_some_and(|actual| actual.contains(title))
                        }) && condition["type"].as_str().is_none_or(|kind| {
                            kind == "any"
                                || window["kind"] == kind
                                || window["subrole"]
                                    == format!(
                                        "AX{}",
                                        if kind == "sheet" {
                                            "Sheet"
                                        } else if kind == "dialog" {
                                            "Dialog"
                                        } else {
                                            "StandardWindow"
                                        }
                                    )
                        })
                    })
                }
                "app" => {
                    let wanted = condition["bundleId"].as_str().or(app);
                    let running = apps["running"].as_array().is_some_and(|apps| {
                        apps.iter().any(|item| {
                            wanted.is_none_or(|wanted| {
                                item["bundleId"] == wanted
                                    || item["pid"]
                                        .as_i64()
                                        .is_some_and(|pid| pid.to_string() == wanted)
                            })
                        })
                    });
                    if condition["event"] == "terminated" {
                        !running
                    } else {
                        running
                    }
                }
                "visualSettle" => {
                    quiet_since.elapsed()
                        >= Duration::from_millis(condition["quietMs"].as_u64().unwrap_or(quiet))
                }
                "file" => {
                    let path = condition["path"]
                        .as_str()
                        .ok_or_else(|| Failure::usage("File wait requires path"))?;
                    let sample = direct::file_state(path);
                    if condition["state"] == "stable" {
                        let entry = file_samples
                            .entry(path.to_string())
                            .or_insert((sample, Instant::now()));
                        if entry.0 != sample {
                            *entry = (sample, Instant::now());
                        }
                        sample.is_some() && entry.1.elapsed() >= Duration::from_millis(500)
                    } else {
                        sample.is_some()
                    }
                }
                _ => false,
            };
            if met {
                matched.push(index);
            }
        }
        if (!args.flag("all") && !matched.is_empty())
            || (args.flag("all") && matched.len() == conditions.len())
        {
            return Ok(
                json!({"matchedConditions":matched,"elapsedMs":started.elapsed().as_millis(),"checks":checks,"trigger":"condition"}),
            );
        }
        if started.elapsed() >= Duration::from_millis(timeout) {
            return Err(Failure::new(
                "wait_timeout",
                format!("No matching condition within {timeout} ms"),
                1,
            ));
        }
        std::thread::sleep(Duration::from_millis(75));
    }
}
