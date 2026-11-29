//! Typed reads of what the telemetry writer and the probe put on disk and on stdout.
use anyhow::{Context, Result};
use serde::Deserialize;
use serde_json::{Map, Value};
use std::{fs, path::Path};

#[derive(Deserialize, Default)]
#[serde(default)]
pub(super) struct Fields {
    pub outcome: Option<String>,
}

/// One committed trace record. Unknown members are ignored; none of their text is kept.
#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub(super) struct Event {
    pub schema_version: Option<u64>,
    pub process_instance_id: Option<String>,
    pub event: Option<String>,
    pub reason: Option<String>,
    pub run_id: Option<String>,
    pub task_id: Option<String>,
    pub fields: Fields,
    pub stats: Map<String, Value>,
}
impl Event {
    pub fn is(&self, name: &str) -> bool {
        self.event.as_deref() == Some(name)
    }
}

/// What a probe mode prints when it finishes or becomes ready.
#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub(super) struct Receipt {
    pub file: Option<String>,
    pub ready: Option<bool>,
    pub flushed: Option<bool>,
    pub stats: Map<String, Value>,
    pub emit_p95_micros: Option<f64>,
    pub emitted_events: Option<u64>,
}

pub(super) fn count(stats: &Map<String, Value>, name: &str) -> Result<u64> {
    stats
        .get(name)
        .and_then(Value::as_u64)
        .with_context(|| format!("telemetry stats have no count {name}"))
}

pub(super) fn text(path: &Path) -> Result<String> {
    Ok(String::from_utf8_lossy(
        &fs::read(path).with_context(|| format!("reading {}", path.display()))?,
    )
    .into_owned())
}

/// Every line of a trace file must be one complete record.
pub(super) fn events(path: &Path) -> Result<Vec<Event>> {
    text(path)?
        .trim()
        .split('\n')
        .filter(|line| !line.is_empty())
        .map(|line| {
            serde_json::from_str(line)
                .with_context(|| format!("incomplete record in {}", path.display()))
        })
        .collect()
}

/// The separately preopened terminal log that belongs to a trace file.
pub(super) fn terminal_path(file: &Path) -> std::path::PathBuf {
    let mut name = file.as_os_str().to_owned();
    name.push(".terminal.jsonl");
    name.into()
}

pub(super) fn terminal(file: &Path) -> Result<Vec<Event>> {
    events(&terminal_path(file))
}
