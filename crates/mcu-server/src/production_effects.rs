//! Compact only external action effects, after internal batch admission has used settle metadata.
use serde_json::{Value, json};

pub fn adapt(data: &mut Value) {
    fn effect(value: &mut Value, preserve_cap: bool) {
        if value["scope"] == "full" || value.get("details").is_some() {
            return;
        }
        // Batch terminal-cap evidence is part of the no-successor safety contract.
        if preserve_cap && value["settled"] == false {
            return;
        }
        if let (Some(kind), Some(summary)) = (value["kind"].as_str(), value["summary"].as_str()) {
            *value = json!({"kind":kind,"summary":summary});
        }
    }
    if let Some(value) = data.get_mut("effect") {
        effect(value, false);
    }
    if let Some(steps) = data.get_mut("steps").and_then(Value::as_array_mut) {
        for step in steps {
            if let Some(value) = step.get_mut("effect") {
                effect(value, true);
            }
        }
    }
}
