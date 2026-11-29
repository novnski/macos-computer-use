//! The JavaScript value behavior the round report depends on: JSON as `JSON.parse` and
//! `JSON.stringify` treat it, string coercion, number formatting, UTF-16 slicing and the
//! default `localeCompare` order. The frozen report is the specification for each function.
pub use super::json::{parse, stringify};
use anyhow::{Result, ensure};
use std::{cmp::Ordering, ffi::c_void};

/// A parsed JSON value. Objects keep JavaScript property order.
#[derive(Clone, Debug, PartialEq)]
pub enum Json {
    Null,
    Bool(bool),
    Number(f64),
    String(String),
    Array(Vec<Json>),
    Object(Vec<(String, Json)>),
}

/// A JavaScript string may hold half of a surrogate pair. A Rust string cannot, so a lone
/// half is carried as one private-use scalar and restored when the text is written.
const LONE: u32 = 0x10_0000;

pub(super) fn lone(unit: u16) -> char {
    char::from_u32(LONE + u32::from(unit)).unwrap_or(char::REPLACEMENT_CHARACTER)
}

pub(super) fn lone_unit(c: char) -> Option<u16> {
    let code = (c as u32).wrapping_sub(LONE);
    (0xD800..=0xDFFF)
        .contains(&code)
        .then(|| u16::try_from(code).unwrap_or(0xFFFD))
}

impl Json {
    /// Property read. Anything but an object has none of the properties the report reads.
    pub fn get(&self, key: &str) -> Option<&Json> {
        match self {
            Json::Object(entries) => entries
                .iter()
                .find(|(name, _)| name == key)
                .map(|(_, value)| value),
            _ => None,
        }
    }

    pub fn string(text: impl Into<String>) -> Json {
        Json::String(text.into())
    }

    pub fn as_str(&self) -> Option<&str> {
        match self {
            Json::String(text) => Some(text),
            _ => None,
        }
    }
}

/// `value ?? fallback`.
pub fn present(value: Option<&Json>) -> Option<&Json> {
    value.filter(|value| **value != Json::Null)
}

/// JavaScript truthiness of a parsed value.
pub fn truthy(value: Option<&Json>) -> bool {
    match value {
        None | Some(Json::Null) => false,
        Some(Json::Bool(flag)) => *flag,
        Some(Json::Number(number)) => *number != 0.0 && !number.is_nan(),
        Some(Json::String(text)) => !text.is_empty(),
        Some(Json::Array(_) | Json::Object(_)) => true,
    }
}

/// `String(value)`.
pub fn string(value: &Json) -> String {
    match value {
        Json::Null => "null".into(),
        Json::Bool(flag) => flag.to_string(),
        Json::Number(number) => number_text(*number),
        Json::String(text) => text.clone(),
        Json::Array(items) => join(items, ","),
        Json::Object(_) => "[object Object]".into(),
    }
}

/// `String(value)` where the value may be `undefined`.
pub fn string_or_undefined(value: Option<&Json>) -> String {
    value.map_or_else(|| "undefined".into(), string)
}

/// `Array.prototype.join`.
pub fn join(items: &[Json], separator: &str) -> String {
    items
        .iter()
        .map(|item| match item {
            Json::Null => String::new(),
            other => string(other),
        })
        .collect::<Vec<_>>()
        .join(separator)
}

/// `Number(value)` for the comparison of a score with 1.
pub fn number(value: Option<&Json>) -> f64 {
    match value {
        None => f64::NAN,
        Some(Json::Null) => 0.0,
        Some(Json::Bool(flag)) => f64::from(u8::from(*flag)),
        Some(Json::Number(number)) => *number,
        Some(other) => string_number(&string(other)),
    }
}

fn string_number(text: &str) -> f64 {
    let text = trim(text);
    if text.is_empty() {
        return 0.0;
    }
    for (prefix, radix) in [
        ("0x", 16),
        ("0X", 16),
        ("0o", 8),
        ("0O", 8),
        ("0b", 2),
        ("0B", 2),
    ] {
        if let Some(digits) = text.strip_prefix(prefix) {
            return if !digits.is_empty() && digits.chars().all(|c| c.is_digit(radix)) {
                digits.chars().fold(0.0, |sum, c| {
                    sum * f64::from(radix) + f64::from(c.to_digit(radix).unwrap_or(0))
                })
            } else {
                f64::NAN
            };
        }
    }
    let unsigned = text.strip_prefix(['+', '-']).unwrap_or(text);
    if unsigned == "Infinity" {
        return if text.starts_with('-') {
            f64::NEG_INFINITY
        } else {
            f64::INFINITY
        };
    }
    let (mantissa, exponent) = match unsigned.split_once(['e', 'E']) {
        Some((mantissa, exponent)) => (mantissa, Some(exponent)),
        None => (unsigned, None),
    };
    let digits = |part: &str| part.bytes().all(|byte| byte.is_ascii_digit());
    let (whole, fraction) = mantissa.split_once('.').unwrap_or((mantissa, ""));
    let exponent_ok = exponent.is_none_or(|part| {
        let part = part.strip_prefix(['+', '-']).unwrap_or(part);
        !part.is_empty() && digits(part)
    });
    if !digits(whole) || !digits(fraction) || whole.len() + fraction.len() == 0 || !exponent_ok {
        return f64::NAN;
    }
    text.parse().unwrap_or(f64::NAN)
}

/// `Number.prototype.toString()`: the shortest digits that read back as the same double.
pub fn number_text(value: f64) -> String {
    if value.is_nan() {
        return "NaN".into();
    }
    if value == 0.0 {
        return "0".into();
    }
    let sign = if value < 0.0 { "-" } else { "" };
    if value.is_infinite() {
        return format!("{sign}Infinity");
    }
    let scientific = format!("{:e}", value.abs());
    let (mantissa, exponent) = scientific.split_once('e').unwrap_or((&scientific, "0"));
    let digits = mantissa.replace('.', "");
    let count = i32::try_from(digits.len()).unwrap_or(i32::MAX);
    let point = exponent.parse::<i32>().unwrap_or(0) + 1;
    let zeros = |count: i32| "0".repeat(usize::try_from(count).unwrap_or(0));
    let body = if count <= point && point <= 21 {
        format!("{digits}{}", zeros(point - count))
    } else if 0 < point && point <= 21 {
        let (whole, fraction) = digits.split_at(usize::try_from(point).unwrap_or(0));
        format!("{whole}.{fraction}")
    } else if -6 < point && point <= 0 {
        format!("0.{}{digits}", zeros(-point))
    } else {
        let power = point - 1;
        let mark = if power < 0 { '-' } else { '+' };
        let (first, rest) = digits.split_at(1);
        let rest = if rest.is_empty() {
            String::new()
        } else {
            format!(".{rest}")
        };
        format!("{first}{rest}e{mark}{}", power.abs())
    };
    format!("{sign}{body}")
}

/// `Number.prototype.toFixed(digits)`: rounds the exact binary value, a tie going up.
pub fn fixed(value: f64, digits: usize) -> String {
    if value.is_nan() || value.abs() >= 1e21 {
        return number_text(value);
    }
    // 1,074 fractional digits hold every double exactly.
    let exact = format!("{:.1100}", value.abs());
    let (whole, fraction) = exact.split_once('.').unwrap_or((&exact, ""));
    let mut kept: Vec<u8> = [whole.as_bytes(), &fraction.as_bytes()[..digits]].concat();
    if fraction.as_bytes()[digits] >= b'5' {
        let mut index = kept.len();
        loop {
            if index == 0 {
                kept.insert(0, b'1');
                break;
            }
            index -= 1;
            if kept[index] == b'9' {
                kept[index] = b'0';
            } else {
                kept[index] += 1;
                break;
            }
        }
    }
    let text = String::from_utf8_lossy(&kept).into_owned();
    let (whole, fraction) = text.split_at(text.len() - digits);
    let sign = if value < 0.0 { "-" } else { "" };
    if digits == 0 {
        format!("{sign}{whole}")
    } else {
        format!("{sign}{whole}.{fraction}")
    }
}

/// White space and line terminators as `String.prototype.trim` and `\s` define them.
pub fn is_space(c: char) -> bool {
    matches!(
        c,
        '\t' | '\n' | '\u{b}' | '\u{c}' | '\r' | ' ' | '\u{a0}' | '\u{1680}' | '\u{2000}'
            ..='\u{200a}'
                | '\u{2028}'
                | '\u{2029}'
                | '\u{202f}'
                | '\u{205f}'
                | '\u{3000}'
                | '\u{feff}'
    )
}

pub fn trim(text: &str) -> &str {
    text.trim_matches(is_space)
}

/// `text.replace(/\s+/g, " ")`.
pub fn collapse_spaces(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut in_space = false;
    for c in text.chars() {
        if is_space(c) {
            if !in_space {
                out.push(' ');
            }
            in_space = true;
        } else {
            out.push(c);
            in_space = false;
        }
    }
    out
}

fn units(c: char) -> usize {
    if lone_unit(c).is_some() {
        1
    } else {
        c.len_utf16()
    }
}

/// `text.slice(0, end)`, counted in UTF-16 units. A pair cut in half leaves its first half.
pub fn slice(text: &str, end: usize) -> String {
    let mut out = String::new();
    let mut used = 0;
    for c in text.chars() {
        let width = units(c);
        if used + width > end {
            if used < end {
                let mut pair = [0; 2];
                out.push(lone(c.encode_utf16(&mut pair)[0]));
            }
            break;
        }
        out.push(c);
        used += width;
    }
    out
}

/// Joins the two halves of a pair that a removal left side by side.
pub fn mend(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut first: Option<u16> = None;
    for c in text.chars() {
        let unit = lone_unit(c);
        if let (Some(high), Some(low)) = (first, unit)
            && let Some(Ok(pair)) = char::decode_utf16([high, low]).next()
        {
            out.push(pair);
            first = None;
            continue;
        }
        if let Some(high) = first.take() {
            out.push(lone(high));
        }
        match unit {
            Some(high) if high < 0xDC00 => first = Some(high),
            _ => out.push(c),
        }
    }
    if let Some(high) = first {
        out.push(lone(high));
    }
    out
}

pub fn utf16(text: &str) -> Vec<u16> {
    let mut out = Vec::with_capacity(text.len());
    for c in text.chars() {
        match lone_unit(c) {
            Some(unit) => out.push(unit),
            None => out.extend(c.encode_utf16(&mut [0; 2]).iter()),
        }
    }
    out
}

/// Text as a file or terminal receives it: a lone surrogate half becomes U+FFFD.
pub fn encoded(text: &str) -> String {
    text.chars()
        .map(|c| {
            if lone_unit(c).is_some() {
                char::REPLACEMENT_CHARACTER
            } else {
                c
            }
        })
        .collect()
}

/// Sorts as `Array.prototype.sort` does with a comparator on strings by UTF-16 unit.
pub fn compare_units(left: &str, right: &str) -> Ordering {
    utf16(left).cmp(&utf16(right))
}

#[link(name = "icucore")]
unsafe extern "C" {
    fn ucol_open(locale: *const std::ffi::c_char, status: *mut i32) -> *mut c_void;
    fn ucol_close(collator: *mut c_void);
    fn ucol_setAttribute(collator: *mut c_void, attribute: i32, value: i32, status: *mut i32);
    fn ucol_strcoll(
        collator: *const c_void,
        source: *const u16,
        source_length: i32,
        target: *const u16,
        target_length: i32,
    ) -> i32;
}

/// The default `String.prototype.localeCompare` of the frozen runtime. Bun compares with the
/// system ICU library under the fixed locale en-US, and canonical equivalents compare equal.
pub struct Collator(*mut c_void);

impl Collator {
    pub fn new() -> Result<Self> {
        const NORMALIZATION_MODE: i32 = 4;
        const ON: i32 = 17;
        let mut status = 0;
        // SAFETY: the locale is a NUL-terminated literal and `status` outlives the call.
        let collator = unsafe { ucol_open(c"en_US".as_ptr(), &mut status) };
        ensure!(
            status <= 0 && !collator.is_null(),
            "ICU collator unavailable: status {status}"
        );
        let collator = Self(collator);
        // SAFETY: `collator.0` is the open collator returned above.
        unsafe { ucol_setAttribute(collator.0, NORMALIZATION_MODE, ON, &mut status) };
        ensure!(
            status <= 0,
            "ICU collator rejected normalization: status {status}"
        );
        Ok(collator)
    }

    pub fn compare(&self, left: &str, right: &str) -> Ordering {
        let (left, right) = (utf16(left), utf16(right));
        let length = |units: &[u16]| i32::try_from(units.len()).unwrap_or(i32::MAX);
        // SAFETY: both buffers are live for the call and their lengths are passed with them.
        let result = unsafe {
            ucol_strcoll(
                self.0,
                left.as_ptr(),
                length(&left),
                right.as_ptr(),
                length(&right),
            )
        };
        result.cmp(&0)
    }
}

impl Drop for Collator {
    fn drop(&mut self) {
        // SAFETY: the pointer came from `ucol_open` and is closed exactly once.
        unsafe { ucol_close(self.0) };
    }
}
