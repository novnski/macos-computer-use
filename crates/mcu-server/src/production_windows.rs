use serde_json::{Value, json};

pub fn window(value: &mut Value) {
    if value.get("id").is_none() {
        return;
    }
    if let Some(bounds) = value.get("bounds").cloned().filter(Value::is_object) {
        value["frame"] = json!({"x":bounds["X"],"y":bounds["Y"],"width":bounds["Width"],"height":bounds["Height"]});
    }
}
pub fn adapt(value: &mut Value) {
    if let Some(windows) = value.get_mut("windows").and_then(Value::as_array_mut) {
        for value in windows {
            window(value);
        }
    }
    for key in ["window", "before", "after"] {
        if let Some(value) = value.get_mut(key) {
            window(value);
        }
    }
}

pub fn result(value: &mut Value) {
    adapt(value);
    if let Some(dispatched) = value["dispatched"].as_bool() {
        value["requiresObservation"] = json!(dispatched);
        if dispatched {
            value["status"] = json!("dispatched");
        }
    }
    if value["unchanged"] == true {
        value["status"] = json!("unchanged");
    }
    for key in ["windowId", "match"] {
        if value.get(key).is_none() {
            let metadata = ["after", "before", "window"]
                .iter()
                .find_map(|field| value[*field].get(key))
                .cloned();
            if let Some(metadata) = metadata {
                value[key] = metadata;
            }
        }
    }
}
