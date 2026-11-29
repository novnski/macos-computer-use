//! Capture the suite outcomes before the coordinator verifies and acknowledges guest artifacts.
use anyhow::Result;
use serde::{Deserialize, Serialize};
use serde_json::Value;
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
        return Ok(String::new());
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
fn verdict(candidate: &str) -> Option<String> {
    let s: Value = serde_json::from_str(candidate).ok()?;
    let label = match s
        .get("outcome")
        .filter(|v| !v.is_null())
        .or_else(|| s.get("status").filter(|v| !v.is_null()))
    {
        Some(v) => v.as_str()?,
        None => {
            if s.get("passed")?.as_bool()? {
                "passed"
            } else {
                "failed"
            }
        }
    };
    matches!(label, "passed" | "failed" | "blocked" | "skipped").then(|| label.to_owned())
}
fn outcome(dir: &Path, name: &str) -> Option<String> {
    // Rows are guest data. A suite's log is a single file in the exchange directory.
    if name.contains(['/', '\0']) {
        return None;
    }
    let s = tail(&dir.join(format!("{name}.log"))).ok()?;
    let object = s.rfind("\n{").map(|i| &s[i + 1..]).unwrap_or(&s);
    verdict(object.trim_matches(space)).or_else(|| s.split('\n').rev().find_map(verdict))
}
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Line {
    pub line: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reported_outcome: Option<String>,
}
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Scan {
    pub rows: Vec<Line>,
    pub artifact_export_exit: Option<f64>,
}
pub(super) fn read_marker(path: &Path) -> Option<String> {
    fs::read(path)
        .ok()
        .map(|v| String::from_utf8_lossy(&v).trim_matches(space).to_owned())
}
pub(super) fn collect(dir: &Path) -> Result<()> {
    let text = fs::read(dir.join("exits.txt")).unwrap_or_default();
    let text = String::from_utf8_lossy(&text);
    let rows = text
        .trim_matches(space)
        .split('\n')
        .filter(|s| !s.is_empty())
        .map(|line| Line {
            line: line.to_owned(),
            reported_outcome: outcome(dir, line.split(' ').next().unwrap_or("")),
        })
        .collect();
    let status = read_marker(&dir.join("artifact-export.exit")).unwrap_or_default();
    let code = (!status.is_empty() && status.bytes().all(|b| b.is_ascii_digit()))
        .then(|| status.parse::<f64>().ok())
        .flatten()
        .filter(|n| n.is_finite());
    println!(
        "{}",
        serde_json::to_string(&Scan {
            rows,
            artifact_export_exit: code
        })?
    );
    Ok(())
}
