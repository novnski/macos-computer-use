use crate::{
    Failure, Result,
    arguments::Arguments,
    runtime::{self, Worker},
    selectors::{observe, selected, target, window_root},
};
use mcu_engine::{EngineRequest, Observation, SetValueOptions};
use serde_json::{Value, json};
use std::path::PathBuf;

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
    let wait = (args.command == "wait")
        .then(|| crate::waits::prepare(args))
        .transpose()?;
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
                let id = args.number("window")? as u32;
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
                value["menuBar"]=worker.value(typed_request(json!({"method":"menu_list","target":target(app),"menu":null,"depth":args.number("depth")?.min(6),"limit":args.number("limit")?}))?,false)?;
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
                json!({"method":"capture","target":target(app),"windowId":args.text("window").map(|_|args.number("window")).transpose()?}),
            )?;
            let EngineRequest::Capture(options) = request else {
                unreachable!("typed capture request");
            };
            let capture = worker.request_capture(options)?;
            worker.consume_capture(&capture, |bytes| {
                runtime::atomic_file_checked(&path, bytes, args.flag("force"), || worker.validate_capture(&capture))?;
                Ok(json!({"path":path,"bytes":bytes.len(),"width":capture.pixel_width,"height":capture.pixel_height,"windowId":capture.window_id,"captureEngine":capture.capture_engine}))
            })
        }
        "set" => {
            let observation = observe(&worker, app, args)?;
            let element = selected(&observation, args)?;
            worker.value(
                EngineRequest::SetValue(SetValueOptions {
                    observation_id: observation.observation_id.clone(),
                    element_id: element.id.clone(),
                    text: args.positional[1].clone(),
                }),
                true,
            )
        }
        "click" | "scroll" => {
            let observation = observe(&worker, app, args)?;
            if let Some((x, y)) = args.coordinates()? {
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
                    json!({"kind":"click","button":args.selection("button")?,"count":args.number("count")?,"durationMs":0,"delivery":delivery,"pointerRoute":"auto"})
                } else {
                    json!({"kind":"scroll","direction":args.selection("direction")?,"amount":args.number("amount")?,"delivery":delivery,"pointerRoute":"auto"})
                };
                return worker.value(typed_request(json!({"method":"compatibility_action","observationId":observation.observation_id,"target":{"kind":"point","x":origin_x+x,"y":origin_y+y,"windowId":window_id},"operation":operation}))?,true);
            }
            let element = selected(&observation, args)?;
            let mut request = json!({"method":args.command.as_str(),"observationId":observation.observation_id,"elementId":element.id});
            match args.command.as_str() {
                "click" => {
                    request["button"] = json!(args.selection("button")?);
                    request["count"] = json!(args.number("count")?);
                    request["durationMs"] = json!(0);
                    request["delivery"] = json!(delivery);
                }
                _ => {
                    request["direction"] = json!(args.selection("direction")?);
                    request["amount"] = json!(args.number("amount")?);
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
                // Match the public focused-key path, including its verified Select All route.
                json!({"method":"compatibility_action","observationId":observation.observation_id,"target":{"kind":"focused"},"operation":{"kind":"key","key":args.positional[1],"durationMs":0,"delivery":delivery}})
            };
            worker.value(typed_request(request)?, true)
        }
        "menu" => {
            let request = if let Some(parts) = args.menu_path()? {
                json!({"method":"menu_invoke","target":target(app),"path":parts})
            } else {
                json!({"method":"menu_list","target":target(app),"menu":args.text("menu"),"depth":args.number("depth")?,"limit":args.number("limit")?})
            };
            worker.value(typed_request(request)?, args.positional.len() > 1)
        }
        "wait" => crate::waits::run(
            &worker,
            args,
            wait.ok_or_else(|| Failure::usage("wait preparation is missing"))?,
        ),
        _ => Err(Failure::usage("Unknown direct command")),
    }
}
