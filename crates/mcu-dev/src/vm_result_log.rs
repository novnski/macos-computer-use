//! Capture the suite outcomes before the coordinator verifies and acknowledges guest artifacts.
use anyhow::{Result, ensure};
use serde::Deserialize;
use serde_json::value::RawValue;
use std::{collections::HashMap, fmt};

use std::{
    fs::{self, OpenOptions},
    io::{Read, Seek, SeekFrom},
    os::unix::fs::OpenOptionsExt,
    path::Path,
};

const TAIL_UNITS: usize = 65_536;
pub(super) fn space(c: char) -> bool {
    c == '\u{feff}' || c.is_whitespace() && c != '\u{85}'
}
fn tail(path: &Path) -> std::io::Result<String> {
    let mut file = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)?;
    let info = file.metadata()?;
    if !info.is_file() {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "suite log is not a regular file",
        ));
    }
    // At most three UTF-8 bytes per UTF-16 unit. Include one boundary character.
    let bytes = info.len().min((3 * TAIL_UNITS + 4) as u64);
    let offset = info.len() - bytes;
    file.seek(SeekFrom::Start(offset))?;
    let mut raw = Vec::with_capacity(bytes as usize);
    file.take(bytes).read_to_end(&mut raw)?;
    let s = String::from_utf8_lossy(&raw);
    let s = if offset == 0 {
        s.strip_prefix('\u{feff}').unwrap_or(&s)
    } else {
        &s
    };
    let mut used = 0;
    for (i, c) in s.char_indices().rev() {
        used += c.len_utf16();
        if used > TAIL_UNITS {
            // A JS slice can begin at the second half of a surrogate pair.
            let suffix = &s[i + c.len_utf8()..];
            return Ok(if used == TAIL_UNITS + 1 && c.len_utf16() == 2 {
                format!("\u{fffd}{suffix}")
            } else {
                suffix.to_owned()
            });
        }
    }
    Ok(s.to_owned())
}
// Map JSON object keys as bytes so unrelated escaped surrogate code units do not
// invalidate a JavaScript log record. Borrow raw values to skip arbitrary nested
// metadata, wide numbers and repeated keys with JSON.parse's last-key semantics.
#[derive(PartialEq, Eq, Hash)]
enum Field {
    Outcome,
    Status,
    Passed,
    Other,
}
impl<'de> Deserialize<'de> for Field {
    fn deserialize<D: serde::Deserializer<'de>>(d: D) -> std::result::Result<Self, D::Error> {
        struct Key;
        impl serde::de::Visitor<'_> for Key {
            type Value = Field;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("a JSON object key")
            }
            fn visit_bytes<E: serde::de::Error>(self, v: &[u8]) -> std::result::Result<Field, E> {
                Ok(match v {
                    b"outcome" => Field::Outcome,
                    b"status" => Field::Status,
                    b"passed" => Field::Passed,
                    _ => Field::Other,
                })
            }
        }
        d.deserialize_bytes(Key)
    }
}
fn verdict(candidate: &str) -> Option<String> {
    // Byte-key decoding permits lone escaped surrogates as JavaScript does. Its
    // raw-string fast path also permits literal controls, so validate records
    // containing control bytes with the strict JSON skipper first.
    if candidate.bytes().any(|b| b < 0x20) {
        serde_json::from_str::<&RawValue>(candidate).ok()?;
    }
    let fields: HashMap<Field, &RawValue> = serde_json::from_str(candidate).ok()?;
    let v = fields
        .get(&Field::Outcome)
        .filter(|v| v.get() != "null")
        .or_else(|| fields.get(&Field::Status).filter(|v| v.get() != "null"));
    let label = if let Some(raw) = v {
        serde_json::from_str::<String>(raw.get()).ok()?
    } else {
        match fields.get(&Field::Passed)?.get() {
            "true" => "passed".into(),
            "false" => "failed".into(),
            _ => return None,
        }
    };
    matches!(label.as_str(), "passed" | "failed" | "blocked" | "skipped").then_some(label)
}
fn outcome(dir: &Path, name: &str) -> Result<Option<String>> {
    if name.contains(['/', '\0']) {
        return Ok(None);
    }
    let path = dir.join(format!("{name}.log"));
    let target = match path.canonicalize() {
        Ok(p) => p,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e.into()),
    };
    ensure!(
        target.starts_with(dir),
        "suite log outside the run directory"
    );
    let s = tail(&target)?;
    let object = s.rfind("\n{").map(|i| &s[i + 1..]).unwrap_or(&s);
    Ok(verdict(object.trim_matches(space)).or_else(|| s.split('\n').rev().find_map(verdict)))
}
pub(super) struct Line {
    pub line: String,
    pub invalid_log: bool,
    pub reported_outcome: Option<String>,
}
pub(super) struct Scan {
    pub rows: Vec<Line>,
    pub artifact_export_exit: Option<f64>,
}
pub(super) fn read_marker(path: &Path) -> Option<String> {
    fs::read(path)
        .ok()
        .map(|v| String::from_utf8_lossy(&v).trim_matches(space).to_owned())
}
pub(super) fn collect(dir: &Path) -> Result<Scan> {
    let text = fs::read(dir.join("exits.txt")).unwrap_or_default();
    let text = String::from_utf8_lossy(&text);
    let rows = text
        .trim_matches(space)
        .split('\n')
        .filter(|s| !s.is_empty())
        .map(|line| {
            let found = outcome(dir, line.split(' ').next().unwrap_or(""));
            Line {
                line: line.to_owned(),
                invalid_log: found.is_err(),
                reported_outcome: found.unwrap_or(None),
            }
        })
        .collect();
    let status = read_marker(&dir.join("artifact-export.exit")).unwrap_or_default();
    let code = (!status.is_empty() && status.bytes().all(|b| b.is_ascii_digit()))
        .then(|| status.parse::<f64>().ok())
        .flatten()
        .filter(|n| n.is_finite());
    Ok(Scan {
        rows,
        artifact_export_exit: code,
    })
}
