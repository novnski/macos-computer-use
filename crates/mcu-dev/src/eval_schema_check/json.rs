//! Parsed JSON as JavaScript sees it: every number a double and object keys in the order they
//! were written, a repeated key keeping its first place and its last value (as `JSON.parse`
//! does). Parsed from text into an IndexMap, so it does not depend on serde_json's features.
//! Also `String()`, `Array.prototype.join` and `JSON.stringify` of such a value.
use indexmap::IndexMap;
use serde::de::{Deserialize, Deserializer, Error, MapAccess, SeqAccess, Visitor};
use std::fmt;

pub(super) enum J {
    Null,
    Bool(bool),
    Num(f64),
    Str(String),
    Arr(Vec<J>),
    Obj(IndexMap<String, J>),
}

impl J {
    pub fn get(&self, key: &str) -> Option<&J> {
        match self {
            J::Obj(map) => map.get(key),
            _ => None,
        }
    }
    pub fn num(&self) -> Option<f64> {
        match self {
            J::Num(n) => Some(*n),
            _ => None,
        }
    }
    pub fn text(&self) -> Option<&str> {
        match self {
            J::Str(s) => Some(s),
            _ => None,
        }
    }
}

impl<'de> Deserialize<'de> for J {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        deserializer.deserialize_any(Reader)
    }
}

struct Reader;
impl<'de> Visitor<'de> for Reader {
    type Value = J;
    fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
        f.write_str("JSON")
    }
    fn visit_unit<E: Error>(self) -> Result<J, E> {
        Ok(J::Null)
    }
    fn visit_bool<E: Error>(self, b: bool) -> Result<J, E> {
        Ok(J::Bool(b))
    }
    fn visit_u64<E: Error>(self, n: u64) -> Result<J, E> {
        Ok(J::Num(n as f64))
    }
    fn visit_i64<E: Error>(self, n: i64) -> Result<J, E> {
        Ok(J::Num(n as f64))
    }
    fn visit_f64<E: Error>(self, n: f64) -> Result<J, E> {
        Ok(J::Num(n))
    }
    fn visit_str<E: Error>(self, s: &str) -> Result<J, E> {
        Ok(J::Str(s.to_owned()))
    }
    fn visit_string<E: Error>(self, s: String) -> Result<J, E> {
        Ok(J::Str(s))
    }
    fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<J, A::Error> {
        let mut items = Vec::new();
        while let Some(item) = seq.next_element()? {
            items.push(item);
        }
        Ok(J::Arr(items))
    }
    fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<J, A::Error> {
        let mut object = IndexMap::new();
        while let Some((key, value)) = map.next_entry::<String, J>()? {
            object.insert(key, value);
        }
        Ok(J::Obj(object))
    }
}

/// Object.entries: integer-index keys in ascending order, then the rest as written.
pub(super) fn entries(object: &IndexMap<String, J>) -> Vec<(&str, &J)> {
    let index = |key: &str| -> Option<u32> {
        let canonical = !key.is_empty()
            && key.bytes().all(|b| b.is_ascii_digit())
            && (key == "0" || !key.starts_with('0'));
        let n = canonical.then(|| key.parse::<u64>().ok()).flatten()?;
        (n < u64::from(u32::MAX)).then_some(n as u32)
    };
    let mut indexed: Vec<_> = object
        .iter()
        .filter_map(|(k, v)| index(k).map(|n| (n, k.as_str(), v)))
        .collect();
    indexed.sort_by_key(|(n, _, _)| *n);
    let mut out: Vec<(&str, &J)> = indexed.into_iter().map(|(_, k, v)| (k, v)).collect();
    out.extend(
        object
            .iter()
            .filter(|(k, _)| index(k).is_none())
            .map(|(k, v)| (k.as_str(), v)),
    );
    out
}

/// `String(v)`.
pub(super) fn to_string(v: &J) -> String {
    match v {
        J::Null => "null".into(),
        other => joined(other),
    }
}

/// How `Array.prototype.join` writes an element: null as nothing, arrays joined by commas.
pub(super) fn joined(v: &J) -> String {
    match v {
        J::Null => String::new(),
        J::Bool(b) => b.to_string(),
        J::Num(n) => js_number(*n),
        J::Str(s) => s.clone(),
        J::Arr(items) => items.iter().map(joined).collect::<Vec<_>>().join(","),
        J::Obj(_) => "[object Object]".into(),
    }
}

/// `JSON.stringify`.
pub(super) fn stringify(v: &J) -> String {
    match v {
        J::Null => "null".into(),
        J::Bool(b) => b.to_string(),
        J::Num(n) if n.is_finite() => js_number(*n),
        J::Num(_) => "null".into(),
        J::Str(s) => quote(s),
        J::Arr(items) => format!(
            "[{}]",
            items.iter().map(stringify).collect::<Vec<_>>().join(",")
        ),
        J::Obj(object) => format!(
            "{{{}}}",
            entries(object)
                .into_iter()
                .map(|(k, v)| format!("{}:{}", quote(k), stringify(v)))
                .collect::<Vec<_>>()
                .join(",")
        ),
    }
}

/// The caller's lossless form of JavaScript strings, used only when a request names it
/// (`"encoding": "lone-halves-v1"`): a lone UTF-16 half `u` arrives as U+F0000 + (u - 0xD800),
/// and a real character in U+F0000..=U+F0800 arrives after U+F0800. Otherwise text is plain.
pub(super) const LONE: u32 = 0xF0000;
pub(super) const ESCAPE: char = '\u{F0800}';
thread_local! {
    static ENCODED: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}
pub(super) fn set_encoded(on: bool) {
    ENCODED.with(|flag| flag.set(on));
}
pub(super) fn encoded() -> bool {
    ENCODED.with(std::cell::Cell::get)
}

/// The JavaScript string's characters: Ok(char) or Err(lone UTF-16 half).
pub(super) fn units(s: &str) -> Vec<Result<char, u16>> {
    if !encoded() {
        return s.chars().map(Ok).collect();
    }
    let mut out = Vec::new();
    let mut chars = s.chars();
    while let Some(c) = chars.next() {
        if c == ESCAPE {
            out.extend(chars.next().map(Ok));
        } else if (LONE..LONE + 0x800).contains(&(c as u32)) {
            out.push(Err((0xD800 + (c as u32 - LONE)) as u16));
        } else {
            out.push(Ok(c));
        }
    }
    out
}

/// `string.length`: UTF-16 code units of the JavaScript string.
pub(super) fn length(s: &str) -> usize {
    units(s).iter().map(|u| u.map_or(1, char::len_utf16)).sum()
}

fn quote(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('"');
    for unit in units(s) {
        // JSON.stringify writes a lone half as an escape; the caller's form stays for the rest.
        let c = match unit {
            Err(half) => {
                out.push_str(&format!("\\u{half:04x}"));
                continue;
            }
            Ok(c) if encoded() && (c == ESCAPE || (LONE..LONE + 0x800).contains(&(c as u32))) => {
                out.push(ESCAPE);
                out.push(c);
                continue;
            }
            Ok(c) => c,
        };
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\u{8}' => out.push_str("\\b"),
            '\u{c}' => out.push_str("\\f"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

/// ECMAScript Number::toString for a number, from the shortest round-trip digits.
pub(super) fn js_number(x: f64) -> String {
    if x == 0.0 {
        return "0".into();
    }
    if !x.is_finite() {
        return if x.is_nan() {
            "NaN"
        } else if x > 0.0 {
            "Infinity"
        } else {
            "-Infinity"
        }
        .into();
    }
    let sign = if x < 0.0 { "-" } else { "" };
    let scientific = format!("{:e}", x.abs());
    let (mantissa, exponent) = scientific.split_once('e').unwrap_or((&scientific, "0"));
    let digits: String = mantissa.chars().filter(char::is_ascii_digit).collect();
    let k = digits.len() as i64;
    let n = exponent.parse::<i64>().unwrap_or(0) + 1;
    let body = if k <= n && n <= 21 {
        format!("{digits}{}", "0".repeat((n - k) as usize))
    } else if 0 < n && n <= 21 {
        format!("{}.{}", &digits[..n as usize], &digits[n as usize..])
    } else if -6 < n && n <= 0 {
        format!("0.{}{digits}", "0".repeat((-n) as usize))
    } else {
        let e = n - 1;
        let e = if e >= 0 {
            format!("+{e}")
        } else {
            e.to_string()
        };
        if k == 1 {
            format!("{digits}e{e}")
        } else {
            format!("{}.{}e{e}", &digits[..1], &digits[1..])
        }
    };
    format!("{sign}{body}")
}
