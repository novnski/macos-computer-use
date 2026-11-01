//! Adapt nested native observations while preserving surrounding batch/wait report fields.
use serde_json::{Value, json};

/// Consume the engine's private per-response hint before exposing the direct MCP result.
pub(super) fn prioritize_action_additions(data: &mut Value) {
    use std::collections::HashSet;

    let Some(ids) = data
        .as_object_mut()
        .and_then(|object| object.remove("__mcuNewElementIds"))
    else {
        return;
    };
    let Some(ids) = ids.as_array() else {
        return;
    };
    let priorities = ids.iter().filter_map(Value::as_str).collect::<HashSet<_>>();
    if priorities.len() != ids.len() || priorities.is_empty() {
        return;
    }
    if let Some(elements) = data.get_mut("elements").and_then(Value::as_array_mut) {
        // Stable partition changes presentation only, preserving order within each group.
        elements.sort_by_key(|element| {
            !element["id"]
                .as_str()
                .is_some_and(|id| priorities.contains(id))
        });
    }
}

pub fn adapt(value: &mut Value) {
    let observation = value.get("observationId").is_some()
        || value.get("observedAt").and_then(Value::as_str).is_some()
            && value.get("app").is_some_and(Value::is_object)
            && value.get("windows").is_some_and(Value::is_array)
            && value.get("elements").is_some_and(Value::is_array);
    if observation {
        if let Some(elements) = value.get_mut("elements").and_then(Value::as_array_mut) {
            for row in elements {
                if let Some(row) = row.as_object_mut() {
                    if let Some(id) = row.remove("id") {
                        row.insert("elementId".into(), id);
                    }
                    if let Some(bounds) = row.remove("frame") {
                        row.insert("bounds".into(), bounds);
                    }
                    if row.get("value") == Some(&Value::Null) {
                        row.insert("value".into(), json!(""));
                    }
                }
            }
        }
        if let Some(milliseconds) = value["expiresInMs"].as_u64() {
            value["expiresInSeconds"] = json!(milliseconds.div_ceil(1000));
        }
    }
    for key in ["observation", "capture", "finalCapture", "state"] {
        if let Some(nested) = value.get_mut(key) {
            adapt(nested);
        }
    }
    if let Some(steps) = value.get_mut("steps").and_then(Value::as_array_mut) {
        for step in steps {
            adapt(step);
        }
    }
}

pub fn compact_successor(mut result: rmcp::model::CallToolResult) -> rmcp::model::CallToolResult {
    let Some(output) = result.structured_content.as_mut() else {
        return result;
    };
    let data = &mut output["data"];
    if !data["dispatched"].is_boolean() {
        return result;
    }
    let Some(elements) = data["elements"].as_array() else {
        return result;
    };
    let mut rows = Vec::new();
    for element in elements {
        let Some(presented) = presented(element) else {
            return result;
        };
        if super::interactive_element(&presented)
            || ["AXStaticText", "AXHeading"].contains(&presented.role.as_str())
                && (!presented.title.is_empty() || !presented.value.is_empty())
        {
            rows.push(presented);
        }
    }
    let lines = rows
        .iter()
        .take(40)
        .map(|row| super::element_line(row, row.depth))
        .collect::<Vec<_>>();
    data["elements"] = json!(lines);
    if rows.len() > 40 {
        data["elementsShown"] = json!(40);
        data["elementsTotal"] = json!(rows.len());
        data["message"] = json!(
            format!(
                "{} Elements: 40 of {} shown; observe for the rest.",
                data["message"].as_str().unwrap_or(""),
                rows.len()
            )
            .trim()
        );
    }
    if let Some(item) = result.content.iter_mut().find(|item| {
        serde_json::to_value(item)
            .ok()
            .is_some_and(|item| item["type"] == "text")
    }) {
        *item = rmcp::model::ContentBlock::text(output.to_string());
    }
    result
}

pub(super) fn presented(element: &Value) -> Option<super::PresentedElement> {
    let mut native = element.clone();
    if let Some(row) = native.as_object_mut() {
        for (from, to) in [
            ("elementId", "id"),
            ("bounds", "frame"),
            ("parent", "parentId"),
        ] {
            if let Some(value) = row.remove(from) {
                row.insert(to.into(), value);
            }
        }
    }
    serde_json::from_value::<mcu_engine::ObservedElement>(native)
        .ok()
        .map(super::PresentedElement::from)
}
