//! Existing settings.json format is retained, including nested notices and unknown fields.
use crate::activity_store;
use serde_json::{Value, json};
fn raw() -> Result<Value, String> {
    let root = activity_store::directory();
    if root
        .symlink_metadata()
        .is_ok_and(|m| !m.is_dir() || m.file_type().is_symlink())
    {
        return Err("Activity directory cannot be a symlink".into());
    }
    let Some(data) = activity_store::bytes(&root, "settings.json", 65536)? else {
        return Ok(json!({}));
    };
    let value: Value = serde_json::from_slice(&data)
        .map_err(|_| "Activity settings are corrupt; existing data was preserved".to_owned())?;
    if !value.is_object() {
        return Err("Activity settings must be an object".into());
    }
    Ok(value)
}
/// Public activity settings, in the established reset order. Unknown stored keys are retained.
pub(super) fn defaults() -> &'static [(&'static str, Value)] {
    static DEFAULTS: std::sync::LazyLock<Vec<(&str, Value)>> = std::sync::LazyLock::new(|| {
        vec![
            ("enabled", json!(true)),
            ("maxAgeDays", json!(30)),
            ("maxEntries", json!(5000)),
            ("thumbnails", json!(false)),
            ("displayAwakeAllowed", json!(false)),
            ("notices", json!(false)),
            ("noticePosition", json!("top-center")),
        ]
    });
    &DEFAULTS
}

pub fn read() -> Result<Value, String> {
    let raw = raw()?;
    let mut value = Value::Object(
        defaults()
            .iter()
            .map(|(key, value)| ((*key).to_owned(), value.clone()))
            .collect(),
    );
    for (key, item) in raw.as_object().expect("validated object") {
        if key == "notices" {
            continue;
        }
        if let Some(default) = value.get(key)
            && (default.is_boolean() != item.is_boolean()
                || default.is_number() != item.is_number()
                || default.is_string() != item.is_string())
        {
            continue;
        }
        value[key] = item.clone();
    }
    if raw["notices"].is_object() {
        value["notices"] = json!(raw["notices"]["enabled"].as_bool().unwrap_or(false));
        value["noticePosition"] = raw["notices"]["position"].clone();
    } else if raw["notices"].is_boolean() {
        value["notices"] = raw["notices"].clone();
    }
    value["maxAgeDays"] = json!(
        (value["maxAgeDays"]
            .as_f64()
            .filter(|n| n.is_finite())
            .unwrap_or(30.) as u64)
            .clamp(1, 365)
    );
    value["maxEntries"] = json!(value["maxEntries"].as_u64().unwrap_or(5000).clamp(1, 5000));
    if !["top-center", "top-right", "bottom-center", "bottom-right"]
        .contains(&value["noticePosition"].as_str().unwrap_or(""))
    {
        value["noticePosition"] = json!("top-center");
    }
    Ok(value)
}
pub fn update(key: &str, item: Value) -> Result<Value, String> {
    match key {
        "thumbnails" | "displayAwakeAllowed" | "notices" | "enabled" if item.is_boolean() => {}
        "noticePosition"
            if ["top-center", "top-right", "bottom-center", "bottom-right"]
                .contains(&item.as_str().unwrap_or("")) => {}
        "maxAgeDays" if item.as_u64().is_some_and(|n| (1..=365).contains(&n)) => {}
        "maxEntries" if item.as_u64().is_some_and(|n| (1..=5000).contains(&n)) => {}
        _ => return Err("Invalid activity setting".into()),
    }
    let root = activity_store::secure_directory()?;
    {
        let _lock = activity_store::Lock::acquire(&root)?;
        let mut value = raw()?;
        if key == "notices" || key == "noticePosition" {
            if !value["notices"].is_object() {
                let old = value["notices"].as_bool().unwrap_or(false);
                value["notices"] = json!({"enabled":old,"position":"top-center"});
            }
            value["notices"][if key == "notices" {
                "enabled"
            } else {
                "position"
            }] = item.clone();
        } else {
            value[key] = item.clone();
        }
        activity_store::atomic(
            &root.join("settings.json"),
            &serde_json::to_vec(&value).map_err(|e| e.to_string())?,
        )?;
    }
    let actual = read()?;
    if actual[key] != item {
        return Err("Activity settings readback did not match".into());
    }
    Ok(actual)
}
