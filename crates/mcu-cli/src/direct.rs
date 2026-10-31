use crate::{
    Failure, Result,
    arguments::Arguments,
    runtime::{self, Worker},
};
use mcu_engine::{
    AppTarget, EngineRequest, EngineResponse, Observation, ObserveOptions, ObservedElement,
    ObservedWindow,
};
use serde_json::{Value, json};
use std::{fs, path::PathBuf};

pub fn target(app: &str) -> AppTarget {
    app.parse::<i32>().ok().filter(|pid| *pid > 0).map_or_else(
        || AppTarget::Query { query: app.into() },
        |pid| AppTarget::Pid { pid },
    )
}
pub fn observe(worker: &Worker, app: &str, args: &Arguments) -> Result<Observation> {
    match worker.request(
        EngineRequest::Observe(ObserveOptions::bounded(
            target(app),
            args.integer("limit", 1, 2000, 500)? as usize,
            args.integer("depth", 1, 30, 14)? as usize,
        )),
        false,
    )? {
        EngineResponse::Observe(value) => Ok(value),
        _ => Err(Failure::new(
            "worker_protocol_error",
            "Worker returned the wrong observation response",
            1,
        )),
    }
}
pub fn matches(element: &ObservedElement, args: &Arguments) -> bool {
    let same = |actual: Option<&str>, wanted: Option<&str>| {
        wanted.is_none_or(|wanted| {
            actual.is_some_and(|actual| {
                if args.flag("exact") {
                    actual == wanted
                } else {
                    actual.contains(wanted)
                }
            })
        })
    };
    if let Some(role) = args.text("role") {
        let normalized = if role.starts_with("AX") {
            role.into()
        } else {
            format!(
                "AX{}{}",
                role.chars().next().unwrap_or(' ').to_uppercase(),
                role.chars().skip(1).collect::<String>()
            )
        };
        if element.role.as_deref() != Some(normalized.as_str()) {
            return false;
        }
    }
    same(element.title.as_deref(), args.text("title"))
        && same(element.description.as_deref(), args.text("description"))
        && (args.text("value").is_none()
            || (!element.secure && same(element.value.as_deref(), args.text("value"))))
        && (args.text("label").is_none()
            || same(element.title.as_deref(), args.text("label"))
            || same(element.description.as_deref(), args.text("label")))
}
pub fn window_root<'a>(
    observation: &'a Observation,
    window: &ObservedWindow,
) -> Result<&'a ObservedElement> {
    let roots: Vec<_> = observation
        .elements
        .iter()
        .filter(|element| {
            matches!(element.role.as_deref(), Some("AXWindow" | "AXSheet"))
                && element.frame.is_some()
        })
        .collect();
    let titled: Vec<_> = roots
        .iter()
        .copied()
        .filter(|element| {
            !window.title.is_empty() && element.title.as_deref() == Some(window.title.as_str())
        })
        .collect();
    if titled.len() == 1 {
        return Ok(titled[0]);
    }
    if titled.is_empty() && roots.len() == 1 && observation.windows.len() == 1 {
        return Ok(roots[0]);
    }
    Err(Failure::new(
        if titled.len() > 1 {
            "ambiguous_window"
        } else {
            "window_not_observed"
        },
        "Cannot bind the requested window to one observed AX window. Increase --limit/--depth or use a uniquely titled window; nothing was dispatched.",
        1,
    ))
}
fn selected<'a>(observation: &'a Observation, args: &Arguments) -> Result<&'a ObservedElement> {
    if args.flag("element") {
        return Err(Failure::usage(
            "--element IDs belong to a single connection; select attributes instead",
        ));
    }
    let has_selector = ["role", "title", "description", "label", "value"]
        .iter()
        .any(|key| args.text(key).is_some());
    if !has_selector && args.command != "scroll" {
        return Err(Failure::usage(
            "Select a target with --role/--title/--label/--description/--value",
        ));
    }
    let found: Vec<_> = observation
        .elements
        .iter()
        .filter(|element| {
            if has_selector {
                matches(element, args)
            } else {
                element.role.as_deref() == Some("AXScrollArea")
            }
        })
        .collect();
    if let Some(nth) = args.text("nth") {
        let nth = nth
            .parse::<usize>()
            .ok()
            .filter(|n| *n > 0)
            .ok_or_else(|| Failure::usage("--nth must be a positive integer"))?;
        return found.get(nth - 1).copied().ok_or_else(|| {
            Failure::new(
                "element_not_found",
                "--nth exceeds the number of matches; nothing was dispatched",
                1,
            )
        });
    }
    if found.len() > 1 {
        let mut error = Failure::new(
            "ambiguous_element",
            format!(
                "{} elements match; narrow the selector or pass --nth. Nothing was dispatched.",
                found.len()
            ),
            1,
        );
        error.details = Some(Box::new(
            json!({"candidates":found.iter().take(10).enumerate().map(|(i,e)|json!({"nth":i+1,"element":format!("{} {}",e.role.as_deref().unwrap_or(""),e.title.as_deref().unwrap_or("")),"bounds":e.frame})).collect::<Vec<_>>()}),
        ));
        return Err(error);
    }
    found.first().copied().ok_or_else(|| {
        Failure::new(
            "element_not_found",
            "No element matches; nothing was dispatched",
            1,
        )
    })
}
fn typed_request(value: Value) -> Result<EngineRequest> {
    serde_json::from_value(value).map_err(|error| Failure::usage(error.to_string()))
}
fn observation_value(observation: Observation) -> Result<Value> {
    let mut value = serde_json::to_value(observation)?;
    if let Some(elements) = value["elements"].as_array_mut() {
        for element in elements {
            element["elementId"] = element["id"].clone();
            element["bounds"] = element["frame"].clone();
        }
    }
    Ok(value)
}
pub fn run(args: &Arguments) -> Result<Value> {
    let worker = Worker::connect(args)?;
    let app = args.positional.first().map(String::as_str).unwrap_or("");
    let delivery = if args.flag("foreground") {
        "foreground_lease"
    } else {
        "background"
    };
    match args.command.as_str() {
        "permissions" => worker.value(EngineRequest::Permissions, false),
        "apps" => {
            let value = worker.value(EngineRequest::Applications, false)?;
            let apps = value["running"]
                .as_array()
                .map(|apps| {
                    apps.iter()
                        .filter(|app| args.flag("all") || app["activationPolicy"] == "regular")
                        .cloned()
                        .collect::<Vec<_>>()
                })
                .unwrap_or_default();
            Ok(json!({"apps":apps,"frontmost":value["frontmost"]}))
        }
        "observe" => {
            let mut observation = observe(&worker, app, args)?;
            if args.text("window").is_some() {
                let id = args.integer("window", 1, u32::MAX as u64, 1)? as u32;
                let window = observation
                    .windows
                    .iter()
                    .find(|window| window.window_id == id)
                    .ok_or_else(|| {
                        Failure::new(
                            "window_not_found",
                            "The requested window was not observed",
                            1,
                        )
                    })?;
                let root = window_root(&observation, window)?.id.clone();
                let mut retained = std::collections::HashSet::from([root]);
                loop {
                    let prior = retained.len();
                    for element in &observation.elements {
                        if element
                            .parent_id
                            .as_ref()
                            .is_some_and(|parent| retained.contains(parent))
                        {
                            retained.insert(element.id.clone());
                        }
                    }
                    if retained.len() == prior {
                        break;
                    }
                }
                observation
                    .elements
                    .retain(|element| retained.contains(&element.id));
                observation.windows.retain(|window| window.window_id == id);
            }
            let mut value = observation_value(observation)?;
            if args.flag("menu-bar") {
                value["menuBar"]=worker.value(typed_request(json!({"method":"menu_list","target":target(app),"menu":null,"depth":args.integer("depth",1,30,6)?.min(6),"limit":args.integer("limit",1,2000,500)?}))?,false)?;
            }
            Ok(value)
        }
        "layout" => worker.value(
            typed_request(json!({"method":"system_read","kind":"topology"}))?,
            false,
        ),
        "screenshot" => {
            let path = PathBuf::from(
                args.text("out")
                    .ok_or_else(|| Failure::usage("--out FILE.png is required"))?,
            );
            let path = if path.is_absolute() {
                path
            } else {
                std::env::current_dir()?.join(path)
            };
            if path.exists() && !args.flag("force") {
                return Err(Failure::new(
                    "output_exists",
                    "Output exists; pass --force to replace it",
                    1,
                ));
            }
            let request = typed_request(
                json!({"method":"capture","target":target(app),"windowId":args.text("window").map(|_|args.integer("window",1,u32::MAX as u64,1)).transpose()?}),
            )?;
            let EngineResponse::Capture(capture) = worker.request(request, false)? else {
                return Err(Failure::new("capture_failed", "Worker returned no PNG", 1));
            };
            runtime::atomic_file(&path, &capture.png, args.flag("force"))?;
            Ok(
                json!({"path":path,"bytes":capture.png.len(),"width":capture.pixel_width,"height":capture.pixel_height,"windowId":capture.window_id,"captureEngine":capture.capture_engine}),
            )
        }
        "click" | "scroll" | "set" => {
            let observation = observe(&worker, app, args)?;
            if args.text("x").is_some() || args.text("y").is_some() {
                if [
                    "role",
                    "title",
                    "description",
                    "label",
                    "value",
                    "element",
                    "nth",
                ]
                .iter()
                .any(|key| args.flag(key))
                {
                    return Err(Failure::usage("Use a selector or --x/--y, not both"));
                }
                let coordinate = |key: &str| {
                    args.text(key)
                        .and_then(|value| value.parse::<f64>().ok())
                        .filter(|value| value.is_finite())
                        .ok_or_else(|| {
                            Failure::usage("--x and --y must both be finite coordinates")
                        })
                };
                let (x, y) = (coordinate("x")?, coordinate("y")?);
                let window = observation.windows.first().ok_or_else(|| {
                    Failure::new(
                        "window_not_found",
                        "Observation has no window for local coordinates",
                        1,
                    )
                })?;
                let window_id = window.window_id;
                let frame = window_root(&observation, window)?.frame.ok_or_else(|| {
                    Failure::new("window_not_observed", "Observed AX window has no frame", 1)
                })?;
                let (origin_x, origin_y) = (frame.x, frame.y);
                let operation = if args.command == "click" {
                    json!({"kind":"click","button":args.choice("button",&["left","right","middle"],"left")?,"count":args.integer("count",1,3,1)?,"durationMs":0,"delivery":delivery,"pointerRoute":"auto"})
                } else {
                    json!({"kind":"scroll","direction":args.choice("direction",&["up","down","left","right"],"down")?,"amount":args.integer("amount",1,3000,300)?,"delivery":delivery,"pointerRoute":"auto"})
                };
                return worker.value(typed_request(json!({"method":"compatibility_action","observationId":observation.observation_id,"target":{"kind":"point","x":origin_x+x,"y":origin_y+y,"windowId":window_id},"operation":operation}))?,true);
            }
            let element = selected(&observation, args)?;
            let mut request = json!({"method":if args.command=="set"{"set_value"}else{args.command.as_str()},"observationId":observation.observation_id,"elementId":element.id});
            match args.command.as_str() {
                "set" => {
                    request["text"] = json!(args.positional[1]);
                }
                "click" => {
                    request["button"] =
                        json!(args.choice("button", &["left", "right", "middle"], "left")?);
                    request["count"] = json!(args.integer("count", 1, 3, 1)?);
                    request["durationMs"] = json!(0);
                    request["delivery"] = json!(delivery);
                }
                _ => {
                    request["direction"] = json!(args.choice(
                        "direction",
                        &["up", "down", "left", "right"],
                        "down"
                    )?);
                    request["amount"] = json!(args.integer("amount", 1, 3000, 300)?);
                    request["delivery"] = json!(delivery);
                }
            }
            worker.value(typed_request(request)?, true)
        }
        "type" | "key" => {
            let observation = observe(&worker, app, args)?;
            let request = if args.command == "type" {
                json!({"method":"type_text","observationId":observation.observation_id,"text":args.positional[1],"textRoute":"auto","delivery":delivery})
            } else {
                json!({"method":"press_key","observationId":observation.observation_id,"key":args.positional[1],"durationMs":0,"delivery":delivery})
            };
            worker.value(typed_request(request)?, true)
        }
        "menu" => {
            let request = if let Some(path) = args.positional.get(1) {
                let parts: Vec<_> = path.split('>').map(str::trim).collect();
                if parts.iter().any(|part| part.is_empty()) || parts.len() > 8 {
                    return Err(Failure::usage("Menu path looks like File > Export…"));
                }
                json!({"method":"menu_invoke","target":target(app),"path":parts})
            } else {
                json!({"method":"menu_list","target":target(app),"menu":args.text("menu"),"depth":args.integer("depth",1,6,3)?,"limit":args.integer("limit",1,2000,500)?})
            };
            worker.value(typed_request(request)?, args.positional.len() > 1)
        }
        "wait" => crate::waits::run(&worker, args),
        _ => Err(Failure::usage("Unknown direct command")),
    }
}

pub fn file_state(path: &str) -> Option<(u64, std::time::SystemTime)> {
    fs::metadata(path)
        .ok()
        .and_then(|metadata| Some((metadata.len(), metadata.modified().ok()?)))
}
