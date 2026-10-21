//! A bounded numeric summary, never a copy of event labels, payloads or source paths.
use std::{
    fs::OpenOptions,
    io::Read,
    os::unix::fs::{MetadataExt, OpenOptionsExt},
    path::PathBuf,
};

use serde::Serialize;
use serde_json::Value;

const MAX_FILES: usize = 64;
const MAX_FILE_BYTES: u64 = 4 * 1024 * 1024;
const MAX_TOTAL_BYTES: u64 = 64 * 1024 * 1024;
const MAX_RECORD_BYTES: usize = 16 * 1024;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiagnosticManifest {
    pub schema_version: u8,
    pub telemetry_schema_version: u8,
    pub omitted_files: usize,
    pub files: Vec<DiagnosticFile>,
}

#[derive(Default, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiagnosticFile {
    /// Index in the caller's explicit path list; no private pathname enters the summary.
    pub file_index: usize,
    pub readable: bool,
    pub truncated: bool,
    pub bytes_scanned: usize,
    pub records: u64,
    pub malformed_records: u64,
    pub unsupported_records: u64,
    pub error_records: u64,
    pub abandoned_spans: u64,
    pub panics: u64,
    pub clean_exits: u64,
    pub error_exits: u64,
    pub max_dropped_events: u64,
    pub max_writer_errors: u64,
}

/// Paths must be selected explicitly by the caller. No recursive filesystem discovery, raw
/// error messages, arbitrary event/field names or label values are exported.
pub fn diagnostic_manifest(paths: &[PathBuf]) -> DiagnosticManifest {
    let mut budget = MAX_TOTAL_BYTES;
    let files = paths
        .iter()
        .take(MAX_FILES)
        .enumerate()
        .map(|(index, path)| {
            let mut summary = DiagnosticFile {
                file_index: index,
                ..Default::default()
            };
            let result = (|| -> Result<(), std::io::Error> {
                let file = OpenOptions::new()
                    .read(true)
                    .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
                    .open(path)?;
                let metadata = file.metadata()?;
                // SAFETY: geteuid has no arguments and only returns process metadata.
                let uid = unsafe { libc::geteuid() };
                if !metadata.is_file()
                    || metadata.uid() != uid
                    || metadata.mode() & 0o077 != 0
                    || metadata.nlink() != 1
                {
                    return Err(std::io::ErrorKind::PermissionDenied.into());
                }
                summary.readable = true;
                let limit = budget.min(MAX_FILE_BYTES);
                summary.truncated = metadata.len() > limit;
                let mut bytes = Vec::new();
                file.take(limit).read_to_end(&mut bytes)?;
                budget = budget.saturating_sub(bytes.len() as u64);
                summary.bytes_scanned = bytes.len();
                // Newline is the commit marker used by the writer and crash recovery. A valid
                // JSON object at EOF (or the scan limit) can still be an uncommitted suffix.
                let committed = bytes
                    .iter()
                    .rposition(|byte| *byte == b'\n')
                    .map_or(0, |index| index + 1);
                summary.truncated |= committed < bytes.len();
                let mut legacy_drops = 0_u64;
                for line in bytes[..committed]
                    .split(|byte| *byte == b'\n')
                    .filter(|line| !line.is_empty())
                {
                    if line.len() > MAX_RECORD_BYTES {
                        summary.malformed_records += 1;
                        continue;
                    }
                    let Ok(record) = serde_json::from_slice::<Value>(line) else {
                        summary.malformed_records += 1;
                        continue;
                    };
                    if !matches!(record["schemaVersion"].as_u64(), Some(1 | 2)) {
                        summary.unsupported_records += 1;
                        continue;
                    }
                    summary.records += 1;
                    if record["schemaVersion"] == 1 {
                        legacy_drops = legacy_drops
                            .saturating_add(record["droppedBefore"].as_u64().unwrap_or(0));
                    }
                    summary.error_records += u64::from(record["level"] == "error");
                    summary.abandoned_spans += u64::from(
                        record["event"] == "span_end" && record["fields"]["outcome"] == "abandoned",
                    );
                    summary.panics += u64::from(record["event"] == "process_panic");
                    if record["event"] == "process_exit" {
                        summary.clean_exits += u64::from(record["reason"] == "clean");
                        summary.error_exits += u64::from(record["reason"] != "clean");
                    }
                    summary.max_dropped_events = summary.max_dropped_events.max(
                        record["droppedTotal"]
                            .as_u64()
                            .unwrap_or(0)
                            .max(legacy_drops)
                            .max(record["stats"]["droppedEvents"].as_u64().unwrap_or(0)),
                    );
                    summary.max_writer_errors = summary
                        .max_writer_errors
                        .max(record["stats"]["writerErrors"].as_u64().unwrap_or(0));
                }
                Ok(())
            })();
            if result.is_err() {
                summary.readable = false;
            }
            summary
        })
        .collect();
    DiagnosticManifest {
        schema_version: 1,
        telemetry_schema_version: crate::SCHEMA_VERSION,
        omitted_files: paths.len().saturating_sub(MAX_FILES),
        files,
    }
}
