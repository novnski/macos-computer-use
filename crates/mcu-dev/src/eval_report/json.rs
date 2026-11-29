//! JSON as the frozen report's runtime reads and writes it: `JSON.parse` with JavaScript
//! property order and correctly rounded numbers, and `JSON.stringify(value, null, 2)`.
use super::js::{Json, lone, lone_unit, number_text};
use anyhow::{Result, bail, ensure};
use std::fmt::Write;

/// `JSON.parse`.
pub fn parse(text: &str) -> Result<Json> {
    let mut parser = Parser {
        bytes: text.as_bytes(),
        text,
        at: 0,
    };
    parser.space();
    let value = parser.value(0)?;
    parser.space();
    ensure!(
        parser.at == parser.bytes.len(),
        "JSON has trailing text at byte {}",
        parser.at
    );
    Ok(value)
}

struct Parser<'a> {
    bytes: &'a [u8],
    text: &'a str,
    at: usize,
}

impl Parser<'_> {
    fn space(&mut self) {
        while matches!(self.bytes.get(self.at), Some(b' ' | b'\t' | b'\n' | b'\r')) {
            self.at += 1;
        }
    }

    fn literal(&mut self, word: &str, value: Json) -> Result<Json> {
        ensure!(
            self.bytes[self.at..].starts_with(word.as_bytes()),
            "JSON value is invalid at byte {}",
            self.at
        );
        self.at += word.len();
        Ok(value)
    }

    fn value(&mut self, depth: usize) -> Result<Json> {
        ensure!(depth < 2_000, "JSON nests too deeply");
        match self.bytes.get(self.at) {
            Some(b'n') => self.literal("null", Json::Null),
            Some(b't') => self.literal("true", Json::Bool(true)),
            Some(b'f') => self.literal("false", Json::Bool(false)),
            Some(b'"') => Ok(Json::String(self.string()?)),
            Some(b'[') => {
                self.at += 1;
                let mut items = Vec::new();
                self.space();
                if self.bytes.get(self.at) == Some(&b']') {
                    self.at += 1;
                    return Ok(Json::Array(items));
                }
                loop {
                    self.space();
                    items.push(self.value(depth + 1)?);
                    self.space();
                    match self.bytes.get(self.at) {
                        Some(b',') => self.at += 1,
                        Some(b']') => {
                            self.at += 1;
                            return Ok(Json::Array(items));
                        }
                        _ => bail!("JSON list is unfinished at byte {}", self.at),
                    }
                }
            }
            Some(b'{') => {
                self.at += 1;
                let mut entries: Vec<(String, Json)> = Vec::new();
                self.space();
                if self.bytes.get(self.at) == Some(&b'}') {
                    self.at += 1;
                    return Ok(Json::Object(entries));
                }
                loop {
                    self.space();
                    ensure!(
                        self.bytes.get(self.at) == Some(&b'"'),
                        "JSON object key is missing at byte {}",
                        self.at
                    );
                    let key = self.string()?;
                    self.space();
                    ensure!(
                        self.bytes.get(self.at) == Some(&b':'),
                        "JSON object lacks a colon at byte {}",
                        self.at
                    );
                    self.at += 1;
                    self.space();
                    let value = self.value(depth + 1)?;
                    // A repeated key keeps its first position and takes the last value.
                    match entries.iter_mut().find(|(name, _)| *name == key) {
                        Some(entry) => entry.1 = value,
                        None => entries.push((key, value)),
                    }
                    self.space();
                    match self.bytes.get(self.at) {
                        Some(b',') => self.at += 1,
                        Some(b'}') => {
                            self.at += 1;
                            return Ok(Json::Object(property_order(entries)));
                        }
                        _ => bail!("JSON object is unfinished at byte {}", self.at),
                    }
                }
            }
            Some(b'-' | b'0'..=b'9') => self.number(),
            _ => bail!("JSON value is invalid at byte {}", self.at),
        }
    }

    fn digits(&mut self) -> usize {
        let start = self.at;
        while matches!(self.bytes.get(self.at), Some(b'0'..=b'9')) {
            self.at += 1;
        }
        self.at - start
    }

    fn number(&mut self) -> Result<Json> {
        let start = self.at;
        if self.bytes.get(self.at) == Some(&b'-') {
            self.at += 1;
        }
        let leading_zero = self.bytes.get(self.at) == Some(&b'0');
        let whole = self.digits();
        ensure!(
            whole > 0 && (!leading_zero || whole == 1),
            "JSON number is invalid at byte {start}"
        );
        if self.bytes.get(self.at) == Some(&b'.') {
            self.at += 1;
            ensure!(self.digits() > 0, "JSON number is invalid at byte {start}");
        }
        if matches!(self.bytes.get(self.at), Some(b'e' | b'E')) {
            self.at += 1;
            if matches!(self.bytes.get(self.at), Some(b'+' | b'-')) {
                self.at += 1;
            }
            ensure!(self.digits() > 0, "JSON number is invalid at byte {start}");
        }
        // The standard library rounds a decimal literal to the nearest double, as JSON.parse does.
        Ok(Json::Number(self.text[start..self.at].parse()?))
    }

    fn hex(&mut self) -> Result<u16> {
        let digits = self
            .text
            .get(self.at..self.at + 4)
            .filter(|digits| digits.bytes().all(|byte| byte.is_ascii_hexdigit()));
        let Some(digits) = digits else {
            bail!("JSON string escape is invalid at byte {}", self.at);
        };
        self.at += 4;
        Ok(u16::from_str_radix(digits, 16)?)
    }

    fn string(&mut self) -> Result<String> {
        self.at += 1;
        let mut out = String::new();
        loop {
            let start = self.at;
            while !matches!(
                self.bytes.get(self.at),
                None | Some(b'"' | b'\\' | 0..=0x1f)
            ) {
                self.at += 1;
            }
            out.push_str(&self.text[start..self.at]);
            match self.bytes.get(self.at) {
                Some(b'"') => {
                    self.at += 1;
                    return Ok(out);
                }
                Some(b'\\') => {
                    self.at += 1;
                    let escape = self.bytes.get(self.at).copied();
                    self.at += 1;
                    match escape {
                        Some(b'"') => out.push('"'),
                        Some(b'\\') => out.push('\\'),
                        Some(b'/') => out.push('/'),
                        Some(b'b') => out.push('\u{8}'),
                        Some(b'f') => out.push('\u{c}'),
                        Some(b'n') => out.push('\n'),
                        Some(b'r') => out.push('\r'),
                        Some(b't') => out.push('\t'),
                        Some(b'u') => {
                            let unit = self.hex()?;
                            let low_follows = (0xD800..0xDC00).contains(&unit)
                                && self.bytes[self.at..].starts_with(b"\\u");
                            if low_follows {
                                let rewind = self.at;
                                self.at += 2;
                                let low = self.hex()?;
                                match char::decode_utf16([unit, low]).next() {
                                    Some(Ok(c)) => out.push(c),
                                    _ => {
                                        self.at = rewind;
                                        out.push(lone(unit));
                                    }
                                }
                            } else {
                                match char::from_u32(u32::from(unit)) {
                                    Some(c) => out.push(c),
                                    None => out.push(lone(unit)),
                                }
                            }
                        }
                        _ => bail!("JSON string escape is invalid at byte {}", self.at),
                    }
                }
                _ => bail!("JSON string is unfinished at byte {}", self.at),
            }
        }
    }
}

/// Integer-like keys come first in ascending order, the rest in insertion order.
fn property_order(entries: Vec<(String, Json)>) -> Vec<(String, Json)> {
    let index = |key: &str| {
        key.parse::<u32>()
            .ok()
            .filter(|index| *index != u32::MAX && index.to_string() == key)
    };
    if !entries.iter().any(|(key, _)| index(key).is_some()) {
        return entries;
    }
    let (mut indexed, named): (Vec<_>, Vec<_>) = entries
        .into_iter()
        .partition(|(key, _)| index(key).is_some());
    indexed.sort_by_key(|(key, _)| index(key));
    indexed.into_iter().chain(named).collect()
}

fn quote(text: &str, out: &mut String) {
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
            c => match lone_unit(c) {
                Some(unit) => {
                    let _ = write!(out, "\\u{unit:04x}");
                }
                None => out.push(c),
            },
        }
    }
    out.push('"');
}

fn write_value(value: &Json, depth: usize, out: &mut String) {
    let indent = |depth: usize, out: &mut String| {
        out.push('\n');
        out.push_str(&"  ".repeat(depth));
    };
    match value {
        Json::Null => out.push_str("null"),
        Json::Bool(flag) => out.push_str(if *flag { "true" } else { "false" }),
        Json::Number(number) if number.is_finite() => out.push_str(&number_text(*number)),
        Json::Number(_) => out.push_str("null"),
        Json::String(text) => quote(text, out),
        Json::Array(items) if items.is_empty() => out.push_str("[]"),
        Json::Array(items) => {
            out.push('[');
            for (index, item) in items.iter().enumerate() {
                if index > 0 {
                    out.push(',');
                }
                indent(depth + 1, out);
                write_value(item, depth + 1, out);
            }
            indent(depth, out);
            out.push(']');
        }
        Json::Object(entries) if entries.is_empty() => out.push_str("{}"),
        Json::Object(entries) => {
            out.push('{');
            for (index, (key, item)) in entries.iter().enumerate() {
                if index > 0 {
                    out.push(',');
                }
                indent(depth + 1, out);
                quote(key, out);
                out.push_str(": ");
                write_value(item, depth + 1, out);
            }
            indent(depth, out);
            out.push('}');
        }
    }
}

/// `JSON.stringify(value, null, 2)`.
pub fn stringify(value: &Json) -> String {
    let mut out = String::new();
    write_value(value, 0, &mut out);
    out
}
