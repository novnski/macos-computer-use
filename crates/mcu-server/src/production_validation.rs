//! The frozen public schemas use this bounded JSON subset. Apply Zod-compatible defaults
//! and object stripping before dispatch; malformed inputs never reach the native engine.
use serde_json::{Map, Value};

pub fn normalize(value: Value, schema: &Value) -> Result<Value, String> {
    visit(value, schema, "$", 0)
}

fn visit(value: Value, schema: &Value, path: &str, depth: usize) -> Result<Value, String> {
    let fail = || format!("invalid_input: {path} does not match the published schema");
    if depth > 64 {
        return Err(fail());
    }
    for union in ["oneOf", "anyOf"] {
        if let Some(variants) = schema[union].as_array() {
            return variants
                .iter()
                .find_map(|variant| visit(value.clone(), variant, path, depth + 1).ok())
                .ok_or_else(fail);
        }
    }
    if schema
        .get("const")
        .is_some_and(|expected| expected != &value)
        || schema["enum"]
            .as_array()
            .is_some_and(|allowed| !allowed.contains(&value))
    {
        return Err(fail());
    }
    match schema["type"].as_str() {
        Some("object") => {
            let Value::Object(mut input) = value else {
                return Err(fail());
            };
            let empty = Map::new();
            let properties = schema["properties"].as_object().unwrap_or(&empty);
            let required = schema["required"].as_array();
            let mut output = Map::new();
            for (key, property) in properties {
                let member = input
                    .remove(key)
                    .or_else(|| property.get("default").cloned());
                if let Some(member) = member {
                    output.insert(
                        key.clone(),
                        visit(member, property, &format!("{path}.{key}"), depth + 1)?,
                    );
                } else if required
                    .is_some_and(|required| required.contains(&Value::String(key.clone())))
                {
                    return Err(format!("invalid_input: {path}.{key} is required"));
                }
            }
            if let Some(additional) = schema.get("additionalProperties") {
                if additional == &Value::Bool(false) && !input.is_empty() {
                    return Err(fail());
                }
                if additional != &Value::Bool(false) {
                    for (key, member) in input {
                        output.insert(
                            key.clone(),
                            visit(member, additional, &format!("{path}.{key}"), depth + 1)?,
                        );
                    }
                }
            }
            Ok(Value::Object(output))
        }
        Some("array") => {
            let Value::Array(items) = value else {
                return Err(fail());
            };
            let count = items.len() as u64;
            if schema["minItems"].as_u64().is_some_and(|min| count < min)
                || schema["maxItems"].as_u64().is_some_and(|max| count > max)
            {
                return Err(fail());
            }
            items
                .into_iter()
                .enumerate()
                .map(|(index, item)| {
                    visit(
                        item,
                        &schema["items"],
                        &format!("{path}[{index}]"),
                        depth + 1,
                    )
                })
                .collect::<Result<Vec<_>, _>>()
                .map(Value::Array)
        }
        Some("string") => {
            let Some(text) = value.as_str() else {
                return Err(fail());
            };
            let count = text.encode_utf16().count() as u64;
            if schema["minLength"].as_u64().is_some_and(|min| count < min)
                || schema["maxLength"].as_u64().is_some_and(|max| count > max)
                || schema["format"] == "uuid" && uuid::Uuid::parse_str(text).is_err()
                || schema["pattern"] == "^m?[1-9][0-9]{0,3}$" && {
                    let id = text.strip_prefix('m').unwrap_or(text);
                    id.is_empty()
                        || id.len() > 4
                        || id.starts_with('0')
                        || !id.bytes().all(|byte| byte.is_ascii_digit())
                }
            {
                return Err(fail());
            }
            Ok(value)
        }
        Some("number" | "integer") => {
            let Some(number) = value.as_f64() else {
                return Err(fail());
            };
            if !number.is_finite()
                || schema["type"] == "integer" && number.fract() != 0.0
                || schema["minimum"].as_f64().is_some_and(|min| number < min)
                || schema["maximum"].as_f64().is_some_and(|max| number > max)
                || schema["exclusiveMinimum"]
                    .as_f64()
                    .is_some_and(|min| number <= min)
                || schema["exclusiveMaximum"]
                    .as_f64()
                    .is_some_and(|max| number >= max)
            {
                return Err(fail());
            }
            Ok(value)
        }
        Some("boolean") if !value.is_boolean() => Err(fail()),
        Some("null") if !value.is_null() => Err(fail()),
        _ => Ok(value),
    }
}
