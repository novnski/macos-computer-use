use super::{
    MigrationServer,
    production::{PublicError, PublicResult, success, target, text},
};
use rmcp::model::CallToolResult;
use serde_json::{Value, json};
use tokio_util::sync::CancellationToken;

fn delivery(args: &Value) -> &'static str {
    if args["foreground"] == "lease" || args["delivery"] == "foreground" {
        "foreground_lease"
    } else {
        "background"
    }
}

fn input_target(args: &Value) -> PublicResult<Value> {
    let candidates = [
        args.get("elementId").is_some(),
        args.get("textId").is_some(),
        args.get("markId").is_some(),
        args.get("target").is_some(),
        args.get("x").is_some() || args.get("y").is_some(),
    ];
    if candidates.into_iter().filter(|present| *present).count() != 1 {
        return Err(PublicError::invalid(
            "supply exactly one elementId, textId, markId, focused target or x/y pair",
        ));
    }
    if let Some(id) = args.get("elementId") {
        return Ok(json!({"kind":"element","elementId":id}));
    }
    if let Some(id) = args.get("textId").or_else(|| args.get("markId")) {
        return Ok(
            json!({"kind":"visual","visualId":id.as_str().map(str::to_owned).unwrap_or_else(||format!("m{id}"))}),
        );
    }
    if args["target"] == "focused" {
        return Ok(json!({"kind":"focused"}));
    }
    if args["x"].is_number() && args["y"].is_number() {
        return Ok(json!({"kind":"point","x":args["x"],"y":args["y"]}));
    }
    Err(PublicError::invalid("both x and y are required"))
}

impl MigrationServer {
    pub(super) async fn production_action(
        &self,
        name: &str,
        args: Value,
        cancellation: CancellationToken,
    ) -> PublicResult<CallToolResult> {
        let observation = args["observationId"].clone();
        let mut fields = json!({"observationId":observation});
        let method = match name {
            "macos_set_value" => {
                fields["elementId"] = args["elementId"].clone();
                fields["text"] = args["text"].clone();
                "set_value"
            }
            "macos_select_text" => {
                for key in ["elementId", "text", "prefix", "suffix", "selection"] {
                    if let Some(value) = args.get(key) {
                        fields[key] = value.clone();
                    }
                }
                "select_text"
            }
            "macos_secondary_action" => {
                fields["elementId"] = args["elementId"].clone();
                fields["action"] = args["action"].clone();
                "secondary_action"
            }
            "macos_press_key" if args.get("app").is_some() => {
                if args.get("observationId").is_some() {
                    return Err(PublicError::invalid(
                        "supply app or observationId, not both",
                    ));
                }
                fields = json!({"target":target(text(&args,"app")?),"key":args["key"],"durationMs":args["durationMs"].as_u64().unwrap_or(0),"delivery":delivery(&args)});
                "press_key"
            }
            "macos_drag" => {
                let points = args.get("points").cloned().unwrap_or_else(
                    || json!([{"x":args["x"],"y":args["y"]},{"x":args["to_x"],"y":args["to_y"]}]),
                );
                fields["target"] = json!({"kind":"point","x":points[0]["x"],"y":points[0]["y"]});
                fields["operation"] = json!({"kind":"drag","points":points,"delivery":delivery(&args),"pointerRoute":args["pointerRoute"],"backgroundModifier":args["backgroundModifier"]});
                "compatibility_action"
            }
            "macos_context_menu" => {
                let selected = input_target(&args)?;
                if selected["kind"] == "element" {
                    fields["elementId"] = selected["elementId"].clone();
                    fields["menuMethod"] = args["method"].clone();
                    fields["delivery"] = json!("background");
                    if let Some(path) = args.get("path") {
                        fields["path"] = path.clone();
                    }
                    "context_menu"
                } else {
                    fields["target"] = selected;
                    fields["operation"] = json!({"kind":"context_menu","menuMethod":args["method"],"path":args["path"],"delivery":"background"});
                    "compatibility_action"
                }
            }
            "macos_scroll_to" => {
                fields["elementId"] = args["elementId"].clone();
                for key in [
                    "mode",
                    "vertical",
                    "horizontal",
                    "direction",
                    "pages",
                    "strategy",
                ] {
                    if let Some(value) = args.get(key) {
                        fields[key] = value.clone();
                    }
                }
                "scroll_to"
            }
            _ => {
                let operation = match name {
                    "macos_click" => {
                        let mut operation = json!({"kind":"click","button":args["button"],"count":args["count"],"durationMs":args["durationMs"].as_u64().unwrap_or(0),"delivery":delivery(&args),"pointerRoute":args["pointerRoute"]});
                        for key in ["key", "backgroundModifier"] {
                            if let Some(value) = args.get(key) {
                                operation[key] = value.clone();
                            }
                        }
                        operation
                    }
                    "macos_move" => {
                        json!({"kind":"hover","durationMs":args["durationMs"].as_u64().unwrap_or(1000),"delivery":delivery(&args),"pointerRoute":args["pointerRoute"]})
                    }
                    "macos_scroll" => {
                        json!({"kind":"scroll","direction":args["direction"],"amount":args["amount"],"delivery":delivery(&args),"pointerRoute":"auto"})
                    }
                    "macos_press_key" => {
                        json!({"kind":"key","key":args["key"],"durationMs":args["durationMs"].as_u64().unwrap_or(0),"delivery":delivery(&args)})
                    }
                    "macos_type_text" => {
                        json!({"kind":"type_text","text":args["text"],"mode":args["mode"],"overwrite":args["overwrite"],"disableSubstitutions":args["disableSubstitutions"],"textRoute":args["textRoute"],"delivery":delivery(&args)})
                    }
                    _ => return Err(PublicError::unsupported(name)),
                };
                fields["target"] = if matches!(name, "macos_type_text" | "macos_press_key") {
                    json!({"kind":"focused"})
                } else {
                    input_target(&args)?
                };
                fields["operation"] = operation;
                "compatibility_action"
            }
        };
        Ok(success(
            self.public_action_data(method, fields, &args, cancellation)
                .await?,
        ))
    }
}
