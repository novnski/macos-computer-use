use super::{FORMAT, flag, storage, text};
use crate::EngineError;
use serde_json::{Value, json};
pub(super) fn compiled(workflow: &Value, saved: &Value) -> Value {
    let unverified = workflow["steps"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|s| s.get("expect").is_none_or(Value::is_null))
        .map(|s| s["id"].clone())
        .collect::<Vec<_>>();
    json!({"name":workflow["name"],"path":saved["path"],"steps":workflow["steps"].as_array().map_or(0,Vec::len),"params":workflow["params"],"notes":workflow["notes"],"unverifiedSteps":unverified,"source":saved["source"],"workflow":workflow})
}
pub(super) fn finalize(
    name: &str,
    mut steps: Vec<Value>,
    options: &Value,
    source: &str,
    notes: Vec<String>,
) -> Result<Value, EngineError> {
    let mut params = serde_json::Map::new();
    let mut replacements = Vec::new();
    for (index, step) in steps.iter_mut().enumerate() {
        let _ = step.as_object_mut().map(|s| s.remove("_t"));
        step["id"] = json!(index + 1);
        let kind = text(step, "do").to_owned();
        if ["set_value", "type_text", "paste"].contains(&kind.as_str()) {
            let mut base = text(&step["target"], "name")
                .chars()
                .filter(|c| c.is_ascii_alphanumeric() || *c == '_')
                .take(40)
                .collect::<String>();
            if base.is_empty() || base.as_bytes()[0].is_ascii_digit() {
                base = "text".into();
            }
            base.make_ascii_lowercase();
            let mut key = base.clone();
            for n in 2..=501 {
                if !params.contains_key(&key) {
                    break;
                }
                key = format!("{base}{n}");
            }
            let secret = flag(step, "secret", false);
            let raw = text(step, "value").to_owned();
            let mut param =
                json!({"description":format!("Text for {}",text(&step["target"],"name"))});
            if secret {
                param["secret"] = json!(true);
                let _ = step.as_object_mut().map(|o| o.remove("value"));
            } else {
                if flag(options, "keepValues", true) {
                    param["default"] = json!(raw);
                }
                step["value"] = json!(format!("{{{{{key}}}}}"));
                if raw.len() >= 2 {
                    replacements.push((raw, format!("{{{{{key}}}}}")));
                }
            }
            step["param"] = json!(key);
            params.insert(key, param);
        }
    }
    replacements.sort_by_key(|(raw, _)| std::cmp::Reverse(raw.len()));
    fn replace(value: &mut Value, pairs: &[(String, String)]) {
        match value {
            Value::String(s) => {
                for (raw, param) in pairs {
                    *s = s.replace(raw, param);
                }
            }
            Value::Array(a) => {
                for v in a {
                    replace(v, pairs);
                }
            }
            Value::Object(o) => {
                for v in o.values_mut() {
                    replace(v, pairs);
                }
            }
            _ => {}
        }
    }
    for step in &mut steps {
        for key in ["expect", "conditions", "target", "to", "window"] {
            if let Some(v) = step.get_mut(key) {
                replace(v, &replacements);
            }
        }
        step["summary"] = json!(match text(step, "do") {
            "launch" => format!("Launch {}", text(step, "app")),
            "activate" => format!("Activate {}", text(step, "app")),
            "window" => format!(
                "Window {} in {}",
                text(&step["window"], "operation"),
                step["window"]["title"]
                    .as_str()
                    .unwrap_or(text(step, "app"))
            ),
            "menu" => format!(
                "Menu {}",
                step["menuPath"]
                    .as_array()
                    .map(|p| p
                        .iter()
                        .filter_map(Value::as_str)
                        .collect::<Vec<_>>()
                        .join(" > "))
                    .unwrap_or_default()
            ),
            "set_value" => {
                let role = match text(&step["target"], "role") {
                    "AXTextField" => "text field",
                    "AXTextArea" => "text area",
                    "AXSlider" => "slider",
                    "AXCheckBox" => "checkbox",
                    _ => "control",
                };
                format!(
                    "Set {role} {:?} to {{{{{}}}}}",
                    text(&step["target"], "name"),
                    text(step, "param")
                )
            }
            "type_text" | "paste" => {
                let verb = if text(step, "do") == "paste" {
                    "Paste"
                } else {
                    "Type"
                };
                format!(
                    "{verb} {{{{{}}}}} into {:?}",
                    text(step, "param"),
                    text(&step["target"], "name")
                )
            }
            kind => format!("{} {}", kind, text(&step["target"], "name")),
        });
    }
    let mut apps = steps.iter().map(|s| s["app"].clone()).collect::<Vec<_>>();
    apps.sort_by_key(|a| a.as_str().unwrap_or("").to_owned());
    apps.dedup();
    let workflow = json!({"format":FORMAT,"name":name,"description":options["description"],"recordedAt":chrono::Utc::now().to_rfc3339(),"source":source,"apps":apps,"params":params,"steps":steps,"notes":notes});
    storage::validate(&workflow)?;
    Ok(workflow)
}
