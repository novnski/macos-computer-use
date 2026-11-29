//! The JavaScript values the frozen loaders saw: `JSON.parse` keeps duplicate keys in their first
//! place with the last value, numbers are doubles, and objects list array-index keys first.
//! `String()`, `JSON.stringify` and `Object.keys` follow the same rules.
use anyhow::{Result, bail};
use serde_json::{Map, Number, Value};

pub(super) enum Js {
    Null,
    Bool(bool),
    Num(f64),
    Str(String),
    Arr(Vec<Js>),
    Obj(Vec<(String, Js)>),
}

/// `JSON.parse`: strict JSON, any top-level value. Too large a number is infinite. An escaped
/// lone surrogate, which a Rust string cannot hold, becomes U+FFFD.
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
        let mut out = Vec::new();
        loop {
            let Some(&byte) = self.bytes.get(self.at) else {
                bail!("unterminated string");
            };
            self.at += 1;
            match byte {
                b'"' => return Ok(String::from_utf8(out)?),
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
                    let ch = char::from_u32(code).unwrap_or('\u{fffd}');
                    out.extend_from_slice(ch.encode_utf8(&mut [0; 4]).as_bytes());
                }
                _ => out.push(byte),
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

fn quote(text: &str, out: &mut String) {
    out.push('"');
    for ch in text.chars() {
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

/// `JSON.stringify(value)`.
pub(super) fn stringify(value: &Js, out: &mut String) {
    match value {
        Js::Null => out.push_str("null"),
        Js::Bool(flag) => out.push_str(if *flag { "true" } else { "false" }),
        Js::Num(n) if n.is_finite() => out.push_str(&number(*n)),
        Js::Num(_) => out.push_str("null"),
        Js::Str(text) => quote(text, out),
        Js::Arr(items) => {
            out.push('[');
            for (index, item) in items.iter().enumerate() {
                if index > 0 {
                    out.push(',');
                }
                stringify(item, out);
            }
            out.push(']');
        }
        Js::Obj(_) => {
            out.push('{');
            for (index, (key, item)) in value.entries().into_iter().enumerate() {
                if index > 0 {
                    out.push(',');
                }
                quote(key, out);
                out.push(':');
                stringify(item, out);
            }
            out.push('}');
        }
    }
}

/// The value as the caller receives it through JSON.
pub(super) fn json(value: &Js) -> Value {
    match value {
        Js::Null => Value::Null,
        Js::Bool(flag) => Value::Bool(*flag),
        Js::Num(n) if n.fract() == 0.0 && n.abs() < 9_007_199_254_740_992.0 => {
            Value::from(*n as i64)
        }
        Js::Num(n) => Number::from_f64(*n).map_or(Value::Null, Value::Number),
        Js::Str(text) => Value::String(text.clone()),
        Js::Arr(items) => Value::Array(items.iter().map(json).collect()),
        Js::Obj(_) => Value::Object(
            value
                .entries()
                .into_iter()
                .map(|(k, v)| (k.to_owned(), json(v)))
                .collect::<Map<_, _>>(),
        ),
    }
}

/// `text.slice(0, limit)` in UTF-16 code units. A pair cut in half loses its first half, which
/// a Rust string cannot hold alone.
pub(super) fn slice(text: &str, limit: usize) -> String {
    let mut units = 0;
    text.chars()
        .take_while(|ch| {
            units += ch.len_utf16();
            units <= limit
        })
        .collect()
}
