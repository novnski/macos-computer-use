//! Operator-only CFPreferences access. Update one known key while retaining every other raw value.
use core_foundation::{
    array::CFArray,
    base::{CFType, TCFType},
    boolean::CFBoolean,
    dictionary::CFDictionary,
    number::CFNumber,
    string::CFString,
};
use core_foundation_sys::preferences::{
    CFPreferencesAppSynchronize, CFPreferencesCopyAppValue, CFPreferencesSetAppValue,
};
use serde_json::{Value, json};

fn domain() -> CFString {
    CFString::new(&mcu_engine::interface_settings_domain())
}
fn dictionary() -> Result<CFDictionary<CFString, CFType>, String> {
    let domain = domain();
    if unsafe { CFPreferencesAppSynchronize(domain.as_concrete_TypeRef()) } == 0 {
        return Err("Could not read settings".into());
    }
    let key = CFString::new("InterfaceSettings");
    let raw = unsafe {
        CFPreferencesCopyAppValue(key.as_concrete_TypeRef(), domain.as_concrete_TypeRef())
    };
    if raw.is_null() {
        return Ok(CFDictionary::from_CFType_pairs(&[]));
    }
    let value = unsafe { CFType::wrap_under_create_rule(raw.cast()) };
    let dict = value
        .downcast::<CFDictionary>()
        .ok_or("Settings have an unexpected format; existing values were preserved")?;
    Ok(unsafe { CFDictionary::wrap_under_get_rule(dict.as_concrete_TypeRef()) })
}
fn json_value(value: &CFType, depth: usize) -> Value {
    if depth > 6 {
        return Value::Null;
    }
    if let Some(v) = value.downcast::<CFString>() {
        return json!(v.to_string());
    }
    if let Some(v) = value.downcast::<CFBoolean>() {
        return json!(bool::from(v));
    }
    if let Some(v) = value.downcast::<CFNumber>() {
        return v.to_f64().map_or(Value::Null, |n| {
            if n.fract() == 0.0 && n >= i64::MIN as f64 && n < i64::MAX as f64 {
                json!(n as i64)
            } else {
                json!(n)
            }
        });
    }
    if let Some(v) = value.downcast::<CFArray>() {
        let array: CFArray<CFType> =
            unsafe { CFArray::wrap_under_get_rule(v.as_concrete_TypeRef()) };
        return Value::Array(
            array
                .iter()
                .take(1000)
                .map(|v| json_value(&v, depth + 1))
                .collect(),
        );
    }
    if let Some(v) = value.downcast::<CFDictionary>() {
        let dict: CFDictionary<CFString, CFType> =
            unsafe { CFDictionary::wrap_under_get_rule(v.as_concrete_TypeRef()) };
        let (keys, values) = dict.get_keys_and_values();
        let mut result = serde_json::Map::new();
        for (key, value) in keys.iter().zip(&values).take(1000) {
            let key = unsafe { CFString::wrap_under_get_rule(key.cast()) };
            let value = unsafe { CFType::wrap_under_get_rule(*value) };
            result.insert(key.to_string(), json_value(&value, depth + 1));
        }
        return Value::Object(result);
    }
    Value::Null
}
fn cf_value(value: &Value) -> Result<CFType, String> {
    Ok(match value {
        Value::Bool(v) => CFBoolean::from(*v).as_CFType(),
        Value::String(v) => CFString::new(v).as_CFType(),
        Value::Number(v) => CFNumber::from(v.as_f64().ok_or("Invalid number")?).as_CFType(),
        Value::Array(rows) => {
            CFArray::from_CFTypes(&rows.iter().map(cf_value).collect::<Result<Vec<_>, _>>()?)
                .as_CFType()
        }
        Value::Object(rows) => CFDictionary::from_CFType_pairs(
            &rows
                .iter()
                .map(|(k, v)| Ok((CFString::new(k), cf_value(v)?)))
                .collect::<Result<Vec<_>, String>>()?,
        )
        .as_CFType(),
        _ => return Err("Invalid settings value".into()),
    })
}
pub fn read() -> Result<Value, String> {
    let dict = dictionary()?;
    let mut result = json!({"cursorScale":1.0,"cursorColor":"palette","cursorLabel":"client_app","cursorThinking":true,"clickRipples":true,"windowShadow":true,"menuBarAlways":false,"soundsEnabled":false,"soundName":"Tink","soundEvents":["finished","blocked","stopped"],"blockedApps":[],"blockedSites":[],"blockPasswordManagers":false,"blockFinance":false,"blockDeveloperTools":false,"rustHistoryDays":30,"rustHistoryEnabled":true,"rustCursorEnabled":true});
    let raw = json_value(&dict.as_CFType(), 0);
    if let Some(raw) = raw.as_object() {
        for (key, value) in raw {
            if let Some(default) = result.get(key)
                && (default.is_boolean() && !value.is_boolean()
                    || default.is_number() && !value.is_number()
                    || default.is_array() && !value.is_array()
                    || default.is_string() && !value.is_string())
            {
                continue;
            }
            result[key] = value.clone();
        }
    }
    Ok(result)
}
pub fn update(key: &str, mut value: Value) -> Result<Value, String> {
    match key {
        "cursorScale" => {
            let n = value
                .as_f64()
                .filter(|v| v.is_finite())
                .ok_or("Invalid cursor scale")?;
            value = json!(n.clamp(0.75, 1.75));
        }
        "cursorColor" => {
            if !["wallpaper", "accent", "palette"].contains(&value.as_str().unwrap_or("")) {
                return Err("Invalid cursor colour".into());
            }
        }
        "cursorLabel" => {
            if !["client", "client_app", "none"].contains(&value.as_str().unwrap_or("")) {
                return Err("Invalid cursor label".into());
            }
        }
        "soundEvents" => {
            let values = value
                .as_array()
                .filter(|v| v.len() <= 5)
                .ok_or("Invalid sound events")?;
            if values.iter().any(|v| {
                !["started", "finished", "failed", "blocked", "stopped"]
                    .contains(&v.as_str().unwrap_or(""))
            }) {
                return Err("Invalid sound event".into());
            }
        }
        "soundName" => {
            if !["Tink", "Pop", "Glass", "Purr", "Submarine", "Funk"]
                .contains(&value.as_str().unwrap_or(""))
            {
                return Err("Invalid sound".into());
            }
        }
        "rustHistoryDays" => {
            let n = value
                .as_u64()
                .filter(|n| *n >= 1 && *n <= 365)
                .ok_or("Retention must be 1 to 365 days")?;
            value = json!(n);
        }
        "blockedSites" => {
            let rows = value
                .as_array()
                .filter(|r| r.len() <= 1000)
                .ok_or("At most 1000 sites")?;
            let mut sites = Vec::new();
            for row in rows {
                let site = mcu_browser::policy::normalize_site(row.as_str().ok_or("Invalid site")?)
                    .map_err(|_| "Invalid site pattern")?;
                if !sites.contains(&site) {
                    sites.push(site);
                }
            }
            value = json!(sites);
        }
        "blockedApps" => {
            let rows = value
                .as_array()
                .filter(|r| r.len() <= 500)
                .ok_or("At most 500 apps")?;
            for row in rows {
                if row["key"]
                    .as_str()
                    .is_none_or(|v| v.is_empty() || v.len() > 4096)
                    || row["name"].as_str().is_none_or(|v| v.len() > 120)
                {
                    return Err("Invalid app entry".into());
                }
            }
        }
        "menuBarAlways"
        | "soundsEnabled"
        | "cursorThinking"
        | "clickRipples"
        | "windowShadow"
        | "blockPasswordManagers"
        | "blockFinance"
        | "blockDeveloperTools"
        | "rustHistoryEnabled"
        | "rustCursorEnabled" => {
            if !value.is_boolean() {
                return Err("Expected a switch value".into());
            }
        }
        _ => return Err("Unknown settings key".into()),
    }
    let dict = dictionary()?;
    let (keys, values) = dict.get_keys_and_values();
    let mut pairs = Vec::new();
    for (old_key, old_value) in keys.into_iter().zip(values) {
        let old_key = unsafe { CFString::wrap_under_get_rule(old_key.cast()) };
        if old_key != key {
            pairs.push((old_key, unsafe { CFType::wrap_under_get_rule(old_value) }));
        }
    }
    pairs.push((CFString::new(key), cf_value(&value)?));
    let updated = CFDictionary::from_CFType_pairs(&pairs);
    let domain = domain();
    let setting = CFString::new("InterfaceSettings");
    unsafe {
        CFPreferencesSetAppValue(
            setting.as_concrete_TypeRef(),
            updated.as_CFTypeRef(),
            domain.as_concrete_TypeRef(),
        );
    }
    if unsafe { CFPreferencesAppSynchronize(domain.as_concrete_TypeRef()) } == 0 {
        return Err("Settings could not be saved".into());
    }
    let readback = read()?;
    if readback[key] != value
        && !(readback[key].is_number()
            && value.is_number()
            && readback[key].as_f64() == value.as_f64())
    {
        return Err("Settings readback did not match".into());
    }
    mcu_engine::refresh_interface_settings()
        .map_err(|_| "Settings saved, but policy readback failed".to_owned())?;
    Ok(readback)
}
