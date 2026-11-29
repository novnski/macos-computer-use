//! JSON values as the offline iteration controller treats them: JavaScript property and set
//! semantics, the canonical form behind every digest, and POSIX path arithmetic.
use super::js::{self, Json};
use sha2::{Digest, Sha256};

/// An `Error` message of the controller. The caller prints it after `benchmark iteration: `.
pub type Outcome<T> = Result<T, String>;

/// `requireValue(condition, message)`.
pub fn need(condition: bool, message: &str) -> Outcome<()> {
    if condition {
        Ok(())
    } else {
        Err(message.to_owned())
    }
}

pub fn is_record(value: Option<&Json>) -> bool {
    matches!(value, Some(Json::Object(_)))
}

pub fn units(text: &str) -> usize {
    js::utf16(text).len()
}

/// A string of 1 to 8192 UTF-16 units.
pub fn nonempty(value: Option<&Json>) -> bool {
    matches!(value, Some(Json::String(text)) if !text.is_empty() && units(text) <= 8192)
}

pub fn finite(value: Option<&Json>) -> Option<f64> {
    match value {
        Some(Json::Number(number)) if number.is_finite() => Some(*number),
        _ => None,
    }
}

pub fn positive(value: Option<&Json>) -> bool {
    finite(value).is_some_and(|number| number > 0.0)
}

pub fn ratio(value: Option<&Json>) -> bool {
    finite(value).is_some_and(|number| (0.0..=1.0).contains(&number))
}

/// `Number.isInteger`.
pub fn integer(value: Option<&Json>) -> bool {
    finite(value).is_some_and(|number| number.trunc() == number)
}

/// `Number.isSafeInteger`.
pub fn safe_integer(value: Option<&Json>) -> bool {
    integer(value) && finite(value).is_some_and(|number| number.abs() <= 9_007_199_254_740_991.0)
}

/// `value === "text"`.
pub fn is(value: Option<&Json>, text: &str) -> bool {
    value.and_then(Json::as_str) == Some(text)
}

pub fn hex64(value: Option<&Json>) -> bool {
    value.and_then(Json::as_str).is_some_and(|text| {
        text.len() == 64
            && text
                .bytes()
                .all(|byte| matches!(byte, b'a'..=b'f' | b'0'..=b'9'))
    })
}

/// A string member, or the empty string. For values that validation already checked.
pub fn text<'a>(value: &'a Json, key: &str) -> &'a str {
    value.get(key).and_then(Json::as_str).unwrap_or("")
}

/// A number member, or NaN.
pub fn number(value: &Json, key: &str) -> f64 {
    match value.get(key) {
        Some(Json::Number(number)) => *number,
        _ => f64::NAN,
    }
}

/// An array member, or no elements.
pub fn list<'a>(value: &'a Json, key: &str) -> &'a [Json] {
    match value.get(key) {
        Some(Json::Array(items)) => items,
        _ => &[],
    }
}

pub fn strings(value: &Json, key: &str) -> Vec<String> {
    list(value, key)
        .iter()
        .filter_map(|item| item.as_str().map(str::to_owned))
        .collect()
}

pub fn object(entries: Vec<(&str, Json)>) -> Json {
    Json::Object(
        entries
            .into_iter()
            .map(|(key, value)| (key.to_owned(), value))
            .collect(),
    )
}

pub fn array_of(items: impl IntoIterator<Item = String>) -> Json {
    Json::Array(items.into_iter().map(Json::String).collect())
}

pub fn count(value: usize) -> Json {
    Json::Number(value as f64)
}

fn index(key: &str) -> Option<u32> {
    key.parse::<u32>()
        .ok()
        .filter(|index| *index != u32::MAX && index.to_string() == key)
}

/// `object[key] = value`: an existing key keeps its place, an integer-like key joins the
/// ascending integer keys at the front, any other new key goes last.
pub fn set(target: &mut Json, key: &str, value: Json) {
    let Json::Object(entries) = target else {
        return;
    };
    if let Some(entry) = entries.iter_mut().find(|(name, _)| name == key) {
        entry.1 = value;
        return;
    }
    let at = match index(key) {
        Some(new) => entries
            .iter()
            .position(|(name, _)| index(name).is_none_or(|old| old > new))
            .unwrap_or(entries.len()),
        None => entries.len(),
    };
    entries.insert(at, (key.to_owned(), value));
}

/// `const { [key]: _, ...rest } = value` for an object.
pub fn without(value: &Json, key: &str) -> Json {
    match value {
        Json::Object(entries) => Json::Object(
            entries
                .iter()
                .filter(|(name, _)| name != key)
                .cloned()
                .collect(),
        ),
        _ => Json::Object(Vec::new()),
    }
}

/// `taskKey`: `family/task`.
pub fn task_key(row: &Json) -> String {
    format!("{}/{}", text(row, "family"), text(row, "task"))
}

/// Membership in a `Set` or `includes`: primitives by value, objects and lists never.
pub fn same(left: &Json, right: &Json) -> bool {
    match (left, right) {
        (Json::Null, Json::Null) => true,
        (Json::Bool(a), Json::Bool(b)) => a == b,
        (Json::Number(a), Json::Number(b)) => a == b || (a.is_nan() && b.is_nan()),
        (Json::String(a), Json::String(b)) => a == b,
        _ => false,
    }
}

pub fn includes(items: &[Json], value: &Json) -> bool {
    items.iter().any(|item| same(item, value))
}

pub fn has(items: &[String], value: &str) -> bool {
    items.iter().any(|item| item == value)
}

/// `[...new Set(values)]`.
pub fn distinct(values: &[Json]) -> Vec<Json> {
    let mut out: Vec<Json> = Vec::new();
    for value in values {
        if !includes(&out, value) {
            out.push(value.clone());
        }
    }
    out
}

/// `[...new Set(values)].sort()`: the default sort compares the values as strings by UTF-16 unit.
pub fn unique(values: &[Json]) -> Vec<Json> {
    let mut out = distinct(values);
    out.sort_by(|left, right| js::compare_units(&js::string(left), &js::string(right)));
    out
}

pub fn unique_strings(values: impl IntoIterator<Item = String>) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for value in values {
        if !out.contains(&value) {
            out.push(value);
        }
    }
    sort_strings(&mut out);
    out
}

/// `strings.sort()`.
pub fn sort_strings(values: &mut [String]) {
    values.sort_by(|left, right| js::compare_units(left, right));
}

/// `JSON.stringify(value)` without indentation.
pub fn compact(value: &Json) -> String {
    match value {
        Json::Null => "null".into(),
        Json::Bool(flag) => flag.to_string(),
        Json::Number(number) if number.is_finite() => js::number_text(*number),
        Json::Number(_) => "null".into(),
        Json::String(_) => js::stringify(value),
        Json::Array(items) => format!(
            "[{}]",
            items.iter().map(compact).collect::<Vec<_>>().join(",")
        ),
        Json::Object(entries) => format!(
            "{{{}}}",
            entries
                .iter()
                .map(|(key, item)| format!("{}:{}", quoted(key), compact(item)))
                .collect::<Vec<_>>()
                .join(",")
        ),
    }
}

fn quoted(text: &str) -> String {
    js::stringify(&Json::string(text))
}

/// The canonical text a digest covers: object keys in default sort order, no white space.
pub fn canonical(value: &Json) -> String {
    match value {
        Json::Array(items) => format!(
            "[{}]",
            items.iter().map(canonical).collect::<Vec<_>>().join(",")
        ),
        Json::Object(entries) => {
            let mut sorted: Vec<&(String, Json)> = entries.iter().collect();
            sorted.sort_by(|left, right| js::compare_units(&left.0, &right.0));
            format!(
                "{{{}}}",
                sorted
                    .iter()
                    .map(|(key, item)| format!("{}:{}", quoted(key), canonical(item)))
                    .collect::<Vec<_>>()
                    .join(",")
            )
        }
        other => compact(other),
    }
}

/// `hash`: SHA-256 in lower-case hexadecimal.
pub fn hash(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

/// `hash(text)` of a JavaScript string: its UTF-8 bytes, a lone surrogate half as U+FFFD.
pub fn hash_text(text: &str) -> String {
    hash(js::encoded(text).as_bytes())
}

pub fn digest(value: &Json) -> String {
    hash(canonical(value).as_bytes())
}

/// `digestWithout`: the digest of an analysis or plan without its own `digest` member.
pub fn digest_without(value: &Json) -> String {
    digest(&without(value, "digest"))
}

/// `serialize`: two-space JSON and one newline.
pub fn serialize(value: &Json) -> String {
    format!("{}\n", js::stringify(value))
}

/// `path.resolve(path)` against the working directory.
pub fn resolve(cwd: &str, paths: &[&str]) -> String {
    let mut joined = String::new();
    for path in paths.iter().rev().chain([&cwd]) {
        if !path.is_empty() {
            joined = format!("{path}/{joined}");
            if path.starts_with('/') {
                break;
            }
        }
    }
    let mut parts = Vec::new();
    for part in joined.split('/') {
        match part {
            "" | "." => {}
            ".." => {
                parts.pop();
            }
            part => parts.push(part),
        }
    }
    format!("/{}", parts.join("/"))
}

/// `path.dirname`.
pub fn dirname(path: &str) -> String {
    let trimmed = path.trim_end_matches('/');
    match trimmed.rfind('/') {
        None if path.starts_with('/') => "/".into(),
        None => ".".into(),
        Some(0) => "/".into(),
        Some(at) => match trimmed[..at].trim_end_matches('/') {
            "" => "/".into(),
            parent => parent.to_owned(),
        },
    }
}

/// `path.basename`.
pub fn basename(path: &str) -> &str {
    path.trim_end_matches('/').rsplit('/').next().unwrap_or("")
}
