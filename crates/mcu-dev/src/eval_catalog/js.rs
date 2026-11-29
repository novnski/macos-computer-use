//! The JavaScript values the frozen loaders saw: `JSON.parse` keeps duplicate keys in their first
//! place with the last value, numbers are doubles, and objects list array-index keys first.
//! `String()`, `JSON.stringify` and `Object.keys` follow the same rules.
//!
//! A JavaScript string is UTF-16 and may hold half of a surrogate pair. A Rust string cannot, so
//! each string here is in one canonical form: a lone half is the private-use scalar `UNIT + half`
//! (the convention of `eval_report::js`), and a real character in that private-use range is kept
//! as its two halves, so the form is never ambiguous. A high half followed by a low half is a
//! pair, as in JavaScript. `wire` writes the halves back as JSON escapes and the pairs as
//! characters, so the caller's `JSON.parse` sees the same UTF-16 as the frozen loader did.
use anyhow::{Result, bail};
use serde_json::{Map, Number, Value};

#[derive(Clone)]
pub(super) enum Js {
    Null,
    Bool(bool),
    Num(f64),
    Str(String),
    Arr(Vec<Js>),
    Obj(Vec<(String, Js)>),
}

/// The private-use scalar `UNIT + half` stands for one surrogate half.
const UNIT: u32 = 0x10_0000;

/// The surrogate half a scalar stands for, if it stands for one.
fn half(ch: char) -> Option<u32> {
    let unit = (ch as u32).wrapping_sub(UNIT);
    (0xd800..0xe000).contains(&unit).then_some(unit)
}
fn high(unit: u32) -> bool {
    (0xd800..0xdc00).contains(&unit)
}

/// Appends one UTF-16 code unit sequence's character in canonical form.
fn push(out: &mut String, code: u32) {
    if (0xd800..0xe000).contains(&code) {
        out.push(char::from_u32(UNIT + code).unwrap_or('\u{fffd}'));
    } else if half(char::from_u32(code).unwrap_or('\0')).is_some() {
        let code = code - 0x10000;
        push(out, 0xd800 + (code >> 10));
        push(out, 0xdc00 + (code & 0x3ff));
    } else {
        out.push(char::from_u32(code).unwrap_or('\u{fffd}'));
    }
}

/// A Rust string, such as a path, in canonical form.
pub(super) fn canonical(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for ch in text.chars() {
        push(&mut out, ch as u32);
    }
    out
}

/// `text.length`.
pub(super) fn units(text: &str) -> usize {
    text.chars()
        .map(|ch| {
            if half(ch).is_some() {
                1
            } else {
                ch.len_utf16()
            }
        })
        .sum()
}

/// The canonical text as a Rust string: pairs joined, a lone half replaced by U+FFFD.
pub(super) fn lossy(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut chars = text.chars().peekable();
    while let Some(ch) = chars.next() {
        match half(ch) {
            None => out.push(ch),
            Some(first) => match chars.peek().copied().and_then(half) {
                Some(second) if high(first) && !high(second) => {
                    chars.next();
                    let code = 0x10000 + ((first - 0xd800) << 10) + (second - 0xdc00);
                    out.push(char::from_u32(code).unwrap_or('\u{fffd}'));
                }
                _ => out.push('\u{fffd}'),
            },
        }
    }
    out
}

/// `JSON.parse`: strict JSON, any top-level value. Too large a number is infinite.
pub(super) fn parse(text: &str) -> Result<Js> {
    let mut parser = Parser {
        bytes: text.as_bytes(),
        at: 0,
    };
    parser.space();
    let value = parser.value(0)?;
    parser.space();
    if parser.at != parser.bytes.len() {
        bail!("unexpected text at byte {}", parser.at);
    }
    Ok(value)
}

struct Parser<'a> {
    bytes: &'a [u8],
    at: usize,
}

impl Parser<'_> {
    fn space(&mut self) {
        while matches!(self.bytes.get(self.at), Some(b' ' | b'\t' | b'\n' | b'\r')) {
            self.at += 1;
        }
    }
    fn eat(&mut self, byte: u8) -> bool {
        let found = self.bytes.get(self.at) == Some(&byte);
        self.at += usize::from(found);
        found
    }
    fn value(&mut self, depth: usize) -> Result<Js> {
        if depth > 512 {
            bail!("nested too deeply");
        }
        match self.bytes.get(self.at) {
            Some(b'{') => {
                self.at += 1;
                let mut entries: Vec<(String, Js)> = Vec::new();
                self.space();
                if self.eat(b'}') {
                    return Ok(Js::Obj(entries));
                }
                loop {
                    self.space();
                    let key = self.string()?;
                    self.space();
                    if !self.eat(b':') {
                        bail!("expected ':' at byte {}", self.at);
                    }
                    self.space();
                    let value = self.value(depth + 1)?;
                    match entries.iter_mut().find(|(name, _)| *name == key) {
                        Some(entry) => entry.1 = value,
                        None => entries.push((key, value)),
                    }
                    self.space();
                    if self.eat(b'}') {
                        return Ok(Js::Obj(entries));
                    }
                    if !self.eat(b',') {
                        bail!("expected ',' or '}}' at byte {}", self.at);
                    }
                }
            }
            Some(b'[') => {
                self.at += 1;
                let mut items = Vec::new();
                self.space();
                if self.eat(b']') {
                    return Ok(Js::Arr(items));
                }
                loop {
                    self.space();
                    items.push(self.value(depth + 1)?);
                    self.space();
                    if self.eat(b']') {
                        return Ok(Js::Arr(items));
                    }
                    if !self.eat(b',') {
                        bail!("expected ',' or ']' at byte {}", self.at);
                    }
                }
            }
            Some(b'"') => Ok(Js::Str(self.string()?)),
            Some(b't') => self.word("true", Js::Bool(true)),
            Some(b'f') => self.word("false", Js::Bool(false)),
            Some(b'n') => self.word("null", Js::Null),
            Some(b'-' | b'0'..=b'9') => self.number(),
            _ => bail!("unexpected character at byte {}", self.at),
        }
    }
    fn word(&mut self, word: &str, value: Js) -> Result<Js> {
        if !self.bytes[self.at..].starts_with(word.as_bytes()) {
            bail!("unexpected character at byte {}", self.at);
        }
        self.at += word.len();
        Ok(value)
    }
    fn digits(&mut self) -> usize {
        let start = self.at;
        while matches!(self.bytes.get(self.at), Some(b'0'..=b'9')) {
            self.at += 1;
        }
        self.at - start
    }
    fn number(&mut self) -> Result<Js> {
        let start = self.at;
        self.eat(b'-');
        let leading_zero = self.bytes.get(self.at) == Some(&b'0');
        let whole = self.digits();
        if whole == 0 || (leading_zero && whole > 1) {
            bail!("invalid number at byte {start}");
        }
        if self.eat(b'.') && self.digits() == 0 {
            bail!("invalid number at byte {start}");
        }
        if self.eat(b'e') || self.eat(b'E') {
            if !self.eat(b'+') {
                self.eat(b'-');
            }
            if self.digits() == 0 {
                bail!("invalid number at byte {start}");
            }
        }
        let text = std::str::from_utf8(&self.bytes[start..self.at])?;
        Ok(Js::Num(text.parse::<f64>()?))
    }
    fn hex4(&mut self) -> Result<u32> {
        let digits = self
            .bytes
            .get(self.at..self.at + 4)
            .and_then(|hex| std::str::from_utf8(hex).ok())
            .and_then(|hex| {
                u32::from_str_radix(hex, 16)
                    .ok()
                    .filter(|_| hex.bytes().all(|b| b.is_ascii_hexdigit()))
            });
        let Some(unit) = digits else {
            bail!("invalid escape at byte {}", self.at);
        };
        self.at += 4;
        Ok(unit)
    }
    fn string(&mut self) -> Result<String> {
        if !self.eat(b'"') {
            bail!("expected a string at byte {}", self.at);
        }
        let mut out = String::new();
        loop {
            let Some(&byte) = self.bytes.get(self.at) else {
                bail!("unterminated string");
            };
            self.at += 1;
            match byte {
                b'"' => return Ok(out),
                0..=0x1f => bail!("control character in string at byte {}", self.at - 1),
                b'\\' => {
                    let Some(&escape) = self.bytes.get(self.at) else {
                        bail!("unterminated string");
                    };
                    self.at += 1;
                    let unit = match escape {
                        b'"' | b'\\' | b'/' => u32::from(escape),
                        b'b' => 8,
                        b'f' => 12,
                        b'n' => 10,
                        b'r' => 13,
                        b't' => 9,
                        b'u' => self.hex4()?,
                        _ => bail!("invalid escape at byte {}", self.at - 1),
                    };
                    let mut code = unit;
                    if (0xd800..0xdc00).contains(&unit) && self.bytes[self.at..].starts_with(b"\\u")
                    {
                        let back = self.at;
                        self.at += 2;
                        let low = self.hex4()?;
                        if (0xdc00..0xe000).contains(&low) {
                            code = 0x10000 + ((unit - 0xd800) << 10) + (low - 0xdc00);
                        } else {
                            self.at = back;
                        }
                    }
                    push(&mut out, code);
                }
                _ => {
                    // The text is valid UTF-8, so the character starts here and is whole.
                    let start = self.at - 1;
                    let width = match byte {
                        0xf0.. => 4,
                        0xe0.. => 3,
                        0xc0.. => 2,
                        _ => 1,
                    };
                    let ch = std::str::from_utf8(&self.bytes[start..start + width])?
                        .chars()
                        .next()
                        .unwrap_or('\u{fffd}');
                    self.at = start + width;
                    push(&mut out, ch as u32);
                }
            }
        }
    }
}

fn index_key(key: &str) -> Option<u32> {
    let canonical =
        key == "0" || (!key.starts_with('0') && key.bytes().all(|b| b.is_ascii_digit()));
    key.parse::<u32>()
        .ok()
        .filter(|index| canonical && *index != u32::MAX)
}

impl Js {
    /// Own properties in `Object.keys` order.
    pub(super) fn entries(&self) -> Vec<(&str, &Js)> {
        let Js::Obj(entries) = self else {
            return Vec::new();
        };
        let mut indexed: Vec<(u32, &str, &Js)> = entries
            .iter()
            .filter_map(|(k, v)| index_key(k).map(|i| (i, k.as_str(), v)))
            .collect();
        indexed.sort_by_key(|(index, _, _)| *index);
        let rest = entries
            .iter()
            .filter(|(k, _)| index_key(k).is_none())
            .map(|(k, v)| (k.as_str(), v));
        indexed
            .into_iter()
            .map(|(_, k, v)| (k, v))
            .chain(rest)
            .collect()
    }
    /// `value.key` on an object; any other value has no such property here.
    pub(super) fn get(&self, key: &str) -> Option<&Js> {
        match self {
            Js::Obj(entries) => entries
                .iter()
                .find(|(name, _)| name == key)
                .map(|(_, value)| value),
            _ => None,
        }
    }
}

/// `Number.prototype.toString()`.
pub(super) fn number(value: f64) -> String {
    if value.is_nan() {
        return "NaN".into();
    }
    if value.is_infinite() {
        return if value > 0.0 { "Infinity" } else { "-Infinity" }.into();
    }
    if value == 0.0 {
        return "0".into();
    }
    let scientific = format!("{:e}", value.abs());
    let (mantissa, exponent) = scientific.split_once('e').unwrap_or((&scientific, "0"));
    let digits: String = mantissa.chars().filter(char::is_ascii_digit).collect();
    let (k, n) = (
        digits.len() as i64,
        exponent.parse::<i64>().unwrap_or(0) + 1,
    );
    let body = if k <= n && n <= 21 {
        format!("{digits}{}", "0".repeat((n - k) as usize))
    } else if 0 < n && n <= 21 {
        format!("{}.{}", &digits[..n as usize], &digits[n as usize..])
    } else if -6 < n && n <= 0 {
        format!("0.{}{digits}", "0".repeat((-n) as usize))
    } else {
        let sign = if n - 1 < 0 { '-' } else { '+' };
        let rest = if k > 1 {
            format!(".{}", &digits[1..])
        } else {
            String::new()
        };
        format!("{}{rest}e{sign}{}", &digits[..1], (n - 1).abs())
    };
    if value < 0.0 {
        format!("-{body}")
    } else {
        body
    }
}

/// `String(value)`; `None` is `undefined`.
pub(super) fn string(value: Option<&Js>) -> String {
    match value {
        None => "undefined".into(),
        Some(Js::Null) => "null".into(),
        Some(Js::Bool(flag)) => flag.to_string(),
        Some(Js::Num(n)) => number(*n),
        Some(Js::Str(text)) => text.clone(),
        Some(Js::Arr(items)) => items
            .iter()
            .map(|item| {
                if matches!(item, Js::Null) {
                    String::new()
                } else {
                    string(Some(item))
                }
            })
            .collect::<Vec<_>>()
            .join(","),
        Some(Js::Obj(_)) => "[object Object]".into(),
    }
}

/// How `quote` writes a pair of halves: kept as halves inside canonical text, or as the
/// character it is when the text leaves for the caller.
#[derive(Clone, Copy, PartialEq)]
enum Form {
    Canonical,
    Wire,
}

fn quote(text: &str, out: &mut String, form: Form) {
    out.push('"');
    let mut chars = text.chars().peekable();
    while let Some(ch) = chars.next() {
        if let Some(first) = half(ch) {
            match chars.peek().copied().and_then(half) {
                Some(second) if high(first) && !high(second) => {
                    chars.next();
                    if form == Form::Wire {
                        let code = 0x10000 + ((first - 0xd800) << 10) + (second - 0xdc00);
                        out.push(char::from_u32(code).unwrap_or('\u{fffd}'));
                    } else {
                        out.push(ch);
                        out.push(char::from_u32(UNIT + second).unwrap_or('\u{fffd}'));
                    }
                }
                // JSON.stringify escapes a lone half; the escape is plain text.
                _ => out.push_str(&format!("\\u{first:04x}")),
            }
            continue;
        }
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\u{8}' => out.push_str("\\b"),
            '\u{c}' => out.push_str("\\f"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            ch if (ch as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", ch as u32)),
            ch => out.push(ch),
        }
    }
    out.push('"');
}

/// `JSON.stringify(value)`, as canonical text.
pub(super) fn stringify(value: &Js, out: &mut String) {
    write(value, out, Form::Canonical);
}

/// `JSON.stringify(value)` for the caller's `JSON.parse`: the same text with every pair of halves
/// written as its character.
pub(super) fn wire(value: &Js) -> String {
    let mut out = String::new();
    write(value, &mut out, Form::Wire);
    out
}

fn write(value: &Js, out: &mut String, form: Form) {
    match value {
        Js::Null => out.push_str("null"),
        Js::Bool(flag) => out.push_str(if *flag { "true" } else { "false" }),
        Js::Num(n) if n.is_finite() => out.push_str(&number(*n)),
        Js::Num(_) => out.push_str("null"),
        Js::Str(text) => quote(text, out, form),
        Js::Arr(items) => {
            out.push('[');
            for (index, item) in items.iter().enumerate() {
                if index > 0 {
                    out.push(',');
                }
                write(item, out, form);
            }
            out.push(']');
        }
        Js::Obj(_) => {
            out.push('{');
            for (index, (key, item)) in value.entries().into_iter().enumerate() {
                if index > 0 {
                    out.push(',');
                }
                quote(key, out, form);
                out.push(':');
                write(item, out, form);
            }
            out.push('}');
        }
    }
}

/// The value as an in-process caller receives it: keys sorted, a lone half as U+FFFD.
pub(super) fn json(value: &Js) -> Value {
    match value {
        Js::Null => Value::Null,
        Js::Bool(flag) => Value::Bool(*flag),
        Js::Num(n) if n.fract() == 0.0 && n.abs() < 9_007_199_254_740_992.0 => {
            Value::from(*n as i64)
        }
        Js::Num(n) => Number::from_f64(*n).map_or(Value::Null, Value::Number),
        Js::Str(text) => Value::String(lossy(text)),
        Js::Arr(items) => Value::Array(items.iter().map(json).collect()),
        Js::Obj(_) => Value::Object(
            value
                .entries()
                .into_iter()
                .map(|(k, v)| (lossy(k), json(v)))
                .collect::<Map<_, _>>(),
        ),
    }
}

/// `text.slice(0, limit)` in UTF-16 code units. A pair cut in half keeps its first half.
pub(super) fn slice(text: &str, limit: usize) -> String {
    let mut out = String::new();
    let mut count = 0;
    for ch in text.chars() {
        let width = if half(ch).is_some() {
            1
        } else {
            ch.len_utf16()
        };
        if count + width > limit {
            if count < limit {
                push(&mut out, 0xd800 + ((ch as u32 - 0x10000) >> 10));
            }
            break;
        }
        count += width;
        out.push(ch);
    }
    out
}
