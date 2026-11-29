//! JSON as JavaScript reads, compares and writes it.
use anyhow::{Context, Result, bail, ensure};
use std::{fmt::Write as _, fs};

/// A JSON document as JavaScript holds it. Receipts are staged as `JSON.stringify(value, null, 2)`
/// would write them, and manifests are compared with JavaScript's strict equality, so members keep
/// JavaScript's order and every number is a double.
#[derive(Clone, Debug, PartialEq)]
pub(super) enum Json {
    Null,
    Bool(bool),
    Number(f64),
    Text(String),
    List(Vec<Json>),
    Object(Vec<(String, Json)>),
}

impl Json {
    pub(super) fn get(&self, key: &str) -> Option<&Json> {
        match self {
            Json::Object(members) => members.iter().find(|(k, _)| k == key).map(|(_, v)| v),
            _ => None,
        }
    }

    pub(super) fn text(&self) -> Option<&str> {
        match self {
            Json::Text(text) => Some(text),
            _ => None,
        }
    }

    pub(super) fn truthy(&self) -> bool {
        match self {
            Json::Null => false,
            Json::Bool(value) => *value,
            Json::Number(value) => *value != 0.0,
            Json::Text(text) => !text.is_empty(),
            Json::List(_) | Json::Object(_) => true,
        }
    }

    /// The number, when it is exactly this integer and not negative zero.
    pub(super) fn is_integer(&self, expected: u64) -> bool {
        matches!(self, Json::Number(value) if value.to_bits() == (expected as f64).to_bits())
    }
}

/// Reading a member of `null` throws in JavaScript, so it is an error here too.
pub(super) fn member<'a>(value: &'a Json, key: &str) -> Result<Option<&'a Json>> {
    ensure!(*value != Json::Null, "cannot read {key} of null");
    Ok(value.get(key))
}

pub(super) fn text<'a>(value: &'a Json, key: &str) -> Option<&'a str> {
    value.get(key).and_then(Json::text)
}

struct Parser<'a> {
    source: &'a str,
    at: usize,
}

impl Parser<'_> {
    fn peek(&self) -> Option<u8> {
        self.source.as_bytes().get(self.at).copied()
    }

    fn space(&mut self) {
        while matches!(self.peek(), Some(b' ' | b'\t' | b'\n' | b'\r')) {
            self.at += 1;
        }
    }

    fn expect(&mut self, byte: u8) -> Result<()> {
        ensure!(
            self.peek() == Some(byte),
            "invalid JSON at byte {}",
            self.at
        );
        self.at += 1;
        Ok(())
    }

    fn word(&mut self, word: &str, value: Json) -> Result<Json> {
        ensure!(
            self.source[self.at..].starts_with(word),
            "invalid JSON at byte {}",
            self.at
        );
        self.at += word.len();
        Ok(value)
    }

    fn value(&mut self, depth: usize) -> Result<Json> {
        ensure!(depth < 512, "JSON nests too deeply");
        self.space();
        let value = match self.peek() {
            Some(b'{') => {
                self.at += 1;
                let mut members: Vec<(String, Json)> = Vec::new();
                self.space();
                if self.peek() == Some(b'}') {
                    self.at += 1;
                } else {
                    loop {
                        self.space();
                        let key = self.string()?;
                        self.space();
                        self.expect(b':')?;
                        let value = self.value(depth + 1)?;
                        // A repeated key keeps its first position and takes the last value.
                        match members.iter_mut().find(|(k, _)| *k == key) {
                            Some(existing) => existing.1 = value,
                            None => members.push((key, value)),
                        }
                        if self.peek() == Some(b',') {
                            self.at += 1;
                        } else {
                            self.expect(b'}')?;
                            break;
                        }
                    }
                }
                // JavaScript lists array-index keys first, in numeric order.
                members.sort_by_key(|(key, _)| match array_index(key) {
                    Some(index) => (0, index),
                    None => (1, 0),
                });
                Json::Object(members)
            }
            Some(b'[') => {
                self.at += 1;
                let mut items = Vec::new();
                self.space();
                if self.peek() == Some(b']') {
                    self.at += 1;
                } else {
                    loop {
                        items.push(self.value(depth + 1)?);
                        if self.peek() == Some(b',') {
                            self.at += 1;
                        } else {
                            self.expect(b']')?;
                            break;
                        }
                    }
                }
                Json::List(items)
            }
            Some(b'"') => Json::Text(self.string()?),
            Some(b't') => self.word("true", Json::Bool(true))?,
            Some(b'f') => self.word("false", Json::Bool(false))?,
            Some(b'n') => self.word("null", Json::Null)?,
            _ => self.number()?,
        };
        self.space();
        Ok(value)
    }

    fn digits(&mut self) -> Result<()> {
        ensure!(
            self.peek().is_some_and(|b| b.is_ascii_digit()),
            "invalid JSON number at byte {}",
            self.at
        );
        while self.peek().is_some_and(|b| b.is_ascii_digit()) {
            self.at += 1;
        }
        Ok(())
    }

    fn number(&mut self) -> Result<Json> {
        let start = self.at;
        if self.peek() == Some(b'-') {
            self.at += 1;
        }
        if self.peek() == Some(b'0') {
            self.at += 1;
        } else {
            self.digits()?;
        }
        if self.peek() == Some(b'.') {
            self.at += 1;
            self.digits()?;
        }
        if matches!(self.peek(), Some(b'e' | b'E')) {
            self.at += 1;
            if matches!(self.peek(), Some(b'+' | b'-')) {
                self.at += 1;
            }
            self.digits()?;
        }
        Ok(Json::Number(self.source[start..self.at].parse()?))
    }

    fn hex4(&mut self) -> Result<u32> {
        let digits = self
            .source
            .get(self.at..self.at + 4)
            .filter(|digits| digits.bytes().all(|b| b.is_ascii_hexdigit()))
            .with_context(|| format!("invalid JSON escape at byte {}", self.at))?;
        self.at += 4;
        Ok(u32::from_str_radix(digits, 16)?)
    }

    fn string(&mut self) -> Result<String> {
        self.expect(b'"')?;
        let mut out = String::new();
        loop {
            let start = self.at;
            while self
                .peek()
                .is_some_and(|b| b != b'"' && b != b'\\' && b >= 0x20)
            {
                self.at += 1;
            }
            out.push_str(&self.source[start..self.at]);
            match self.peek() {
                Some(b'"') => {
                    self.at += 1;
                    return Ok(out);
                }
                Some(b'\\') => {
                    self.at += 1;
                    let escape = self.peek().context("unterminated JSON string")?;
                    self.at += 1;
                    out.push(match escape {
                        b'"' | b'\\' | b'/' => escape as char,
                        b'b' => '\u{8}',
                        b'f' => '\u{c}',
                        b'n' => '\n',
                        b'r' => '\r',
                        b't' => '\t',
                        b'u' => {
                            let mut unit = self.hex4()?;
                            if (0xd800..0xdc00).contains(&unit)
                                && self.source[self.at..].starts_with("\\u")
                            {
                                let rewind = self.at;
                                self.at += 2;
                                let low = self.hex4()?;
                                if (0xdc00..0xe000).contains(&low) {
                                    unit = 0x10000 + ((unit - 0xd800) << 10) + (low - 0xdc00);
                                } else {
                                    self.at = rewind;
                                }
                            }
                            // Rust text cannot hold half of a surrogate pair. Refuse it.
                            char::from_u32(unit)
                                .context("JSON text holds an unpaired surrogate escape")?
                        }
                        _ => bail!("invalid JSON escape at byte {}", self.at - 1),
                    });
                }
                _ => bail!("invalid JSON string at byte {}", self.at),
            }
        }
    }
}

/// A canonical array index, the only keys JavaScript reorders.
fn array_index(key: &str) -> Option<u32> {
    key.parse::<u32>()
        .ok()
        .filter(|index| *index != u32::MAX && index.to_string() == key)
}

fn parse_json(source: &str) -> Result<Json> {
    let mut parser = Parser { source, at: 0 };
    let value = parser.value(0)?;
    ensure!(
        parser.at == source.len(),
        "invalid JSON at byte {}",
        parser.at
    );
    Ok(value)
}

pub(super) fn read_json(path: &str) -> Result<Json> {
    let bytes = fs::read(path).with_context(|| format!("read {path}"))?;
    parse_json(&String::from_utf8_lossy(&bytes)).with_context(|| format!("parse {path}"))
}

/// `Number.prototype.toString`: the shortest digits that read back as the same double.
fn js_number(value: f64) -> String {
    if value == 0.0 {
        return "0".into();
    }
    let formatted = format!("{:e}", value.abs());
    let (mantissa, exponent) = formatted.split_once('e').unwrap_or((&formatted, "0"));
    let digits = mantissa.replace('.', "");
    let count = digits.len() as i32;
    let point = exponent.parse::<i32>().unwrap_or(0) + 1;
    let body = if (count..=21).contains(&point) {
        format!("{digits}{}", "0".repeat((point - count) as usize))
    } else if (1..=21).contains(&point) {
        let (whole, fraction) = digits.split_at(point as usize);
        format!("{whole}.{fraction}")
    } else if (-5..=0).contains(&point) {
        format!("0.{}{digits}", "0".repeat(-point as usize))
    } else {
        let sign = if point > 0 { '+' } else { '-' };
        let (first, rest) = digits.split_at(1);
        let rest = if rest.is_empty() {
            String::new()
        } else {
            format!(".{rest}")
        };
        format!("{first}{rest}e{sign}{}", (point - 1).abs())
    };
    if value < 0.0 {
        format!("-{body}")
    } else {
        body
    }
}

pub(super) fn write_text(text: &str, out: &mut String) {
    out.push('"');
    for c in text.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\u{8}' => out.push_str("\\b"),
            '\u{c}' => out.push_str("\\f"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => {
                let _ = write!(out, "\\u{:04x}", c as u32);
            }
            c => out.push(c),
        }
    }
    out.push('"');
}

/// `JSON.stringify(value, null, 2)`.
pub(super) fn write_json(value: &Json, indent: usize, out: &mut String) {
    let line = |out: &mut String, first: bool, indent: usize| {
        out.push_str(if first { "\n" } else { ",\n" });
        out.push_str(&" ".repeat(indent));
    };
    match value {
        Json::Null => out.push_str("null"),
        Json::Bool(value) => out.push_str(if *value { "true" } else { "false" }),
        Json::Number(value) if value.is_finite() => out.push_str(&js_number(*value)),
        Json::Number(_) => out.push_str("null"),
        Json::Text(text) => write_text(text, out),
        Json::List(items) if items.is_empty() => out.push_str("[]"),
        Json::Object(members) if members.is_empty() => out.push_str("{}"),
        Json::List(items) => {
            out.push('[');
            for (index, item) in items.iter().enumerate() {
                line(out, index == 0, indent + 2);
                write_json(item, indent + 2, out);
            }
            out.push('\n');
            out.push_str(&" ".repeat(indent));
            out.push(']');
        }
        Json::Object(members) => {
            out.push('{');
            for (index, (key, item)) in members.iter().enumerate() {
                line(out, index == 0, indent + 2);
                write_text(key, out);
                out.push_str(": ");
                write_json(item, indent + 2, out);
            }
            out.push('\n');
            out.push_str(&" ".repeat(indent));
            out.push('}');
        }
    }
}

/// `String(value)`, which the reference applies before matching a manifest field.
pub(super) fn js_string(value: Option<&Json>) -> String {
    match value {
        None => "undefined".into(),
        Some(Json::Null) => "null".into(),
        Some(Json::Bool(value)) => value.to_string(),
        Some(Json::Number(value)) => js_number(*value),
        Some(Json::Text(text)) => text.clone(),
        Some(Json::Object(_)) => "[object Object]".into(),
        Some(Json::List(items)) => items
            .iter()
            .map(|item| match item {
                Json::Null => String::new(),
                item => js_string(Some(item)),
            })
            .collect::<Vec<_>>()
            .join(","),
    }
}

/// JavaScript's `===` between two possibly absent values: arrays and objects never match.
pub(super) fn same(a: Option<&Json>, b: Option<&Json>) -> bool {
    match (a, b) {
        (None, None) | (Some(Json::Null), Some(Json::Null)) => true,
        (Some(Json::Bool(a)), Some(Json::Bool(b))) => a == b,
        (Some(Json::Number(a)), Some(Json::Number(b))) => a.to_bits() == b.to_bits(),
        (Some(Json::Text(a)), Some(Json::Text(b))) => a == b,
        _ => false,
    }
}
