use super::production::{PublicError, PublicResult, target, text};
use serde_json::{Value, json};

pub fn request(args: &Value) -> PublicResult<(&'static str, Value, bool)> {
    let action = text(args, "action")?;
    match action {
        "start" => {
            let path = args["directory"].as_str().unwrap_or("artifacts/recordings");
            let directory = std::path::PathBuf::from(path);
            let directory = if directory.is_absolute() {
                directory
            } else {
                std::env::current_dir()
                    .map_err(|error| PublicError::invalid(error.to_string()))?
                    .join(directory)
            };
            Ok((
                "recording_start",
                json!({
                    "target":target(text(args,"app")?),"windowId":args["windowId"],
                    "fps":args["fps"].as_u64().unwrap_or(10),
                    "maxDurationSeconds":args["maxDurationMs"].as_u64().unwrap_or(300_000).div_ceil(1000),
                    "maxDurationMs":args["maxDurationMs"].as_u64().unwrap_or(300_000),
                    "maxBytes":args["maxBytes"].as_u64().unwrap_or(512*1024*1024),
                    "audio":false,"engine":args["engine"].as_str().unwrap_or("auto"),
                    "ownerPid":std::process::id(),"directory":directory,"label":args["label"],
                }),
                false,
            ))
        }
        "stop" if args["recordingId"].is_string() => Ok((
            "recording_stop",
            json!({"recording_id":args["recordingId"]}),
            false,
        )),
        "stop" => Ok(("recording_stop_all", json!({}), true)),
        "status" if args["recordingId"].is_string() => Ok((
            "recording_status",
            json!({"recording_id":args["recordingId"]}),
            false,
        )),
        "status" => Ok(("recording_list", json!({}), true)),
        _ => Err(PublicError::invalid(
            "record action must be start, stop or status",
        )),
    }
}

pub fn result(data: Value, multiple: bool) -> Value {
    if multiple {
        json!({"recordings":data,"capabilities":{"continuous":true,"audio":false,"engines":["auto","asset_writer"]}})
    } else {
        json!({"recording":data})
    }
}
