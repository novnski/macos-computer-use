use super::production::{target, text};
use super::production_errors::{PublicError, PublicResult};
use serde_json::{Value, json};

pub fn request(args: &Value) -> PublicResult<(&'static str, Value, bool)> {
    let action = text(args, "action")?;
    match action {
        "start" if args["engine"] == "recording_output" => Err(PublicError {
            code: "recording_redaction_unsupported".into(),
            message: "recording_output writes frames it cannot fill; use auto or asset_writer. Nothing was sent".into(),
            details: json!({"delivery":"not_delivered"}),
        }),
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

pub fn result(mut data: Value, multiple: bool) -> Value {
    match data.as_array_mut() {
        Some(rows) => rows.iter_mut().for_each(public_status),
        None => public_status(&mut data),
    }
    if multiple {
        json!({"recordings":data,"capabilities":{"continuous":true,"audio":false,"engines":["auto","asset_writer"]}})
    } else {
        json!({"recording":data})
    }
}

/// The public engine is the AVAssetWriter that fills secure fields in every frame; the native
/// frame source stays visible as `pipeline`. Counts follow docs/features/capture-privacy.md.
fn public_status(status: &mut Value) {
    let Some(row) = status.as_object_mut() else {
        return;
    };
    if let Some(engine) = row.get("engine").and_then(Value::as_str).map(str::to_owned)
        && engine.ends_with("asset_writer")
    {
        row.insert("pipeline".into(), json!(engine));
        row.insert("engine".into(), json!("asset_writer"));
    }
    let most = row.get("maxRedactions").cloned().unwrap_or(json!(0));
    let masked = row.get("redactedFrames").cloned().unwrap_or(json!(0));
    row.insert("redactions".into(), most.clone());
    row.insert(
        "redaction".into(),
        json!({"maskedFrames":masked,"maxRegions":most,"fill":"#787878"}),
    );
}

/// One `resource_link` per completed recording file (docs/features/protocol.md).
pub fn links(data: &Value) -> Vec<rmcp::model::ContentBlock> {
    let rows = data["recordings"]
        .as_array()
        .cloned()
        .unwrap_or_else(|| vec![data["recording"].clone()]);
    rows.iter()
        .filter(|row| row["state"] == "completed")
        .filter_map(|row| {
            let path = row["path"].as_str()?;
            Some(rmcp::model::ContentBlock::resource_link(
                rmcp::model::Resource::new(super::recording_file_uri(path), "recording.mp4")
                    .with_mime_type("video/mp4")
                    .with_size(row["bytes"].as_u64().unwrap_or(0)),
            ))
        })
        .collect()
}
