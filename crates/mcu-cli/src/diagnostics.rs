//! A manifest that can be attached to a bug report without review. Everything is copied through
//! an allowlist: fixed keys holding booleans, numbers or path-free labels. Summaries, messages and
//! `detail` objects from doctor never pass through whole, because they can hold paths and app rules.
use crate::{Failure, Result, arguments::Arguments, runtime};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::{
    fs,
    path::{Path, PathBuf},
};

const SCHEMA_VERSION: u8 = 1;
/// Doctor check IDs that may appear. An ID added later stays out until it is reviewed here.
const CHECKS: &[&str] = &[
    "accessibility",
    "app",
    "browsers",
    "clients",
    "consent",
    "gateway",
    "installation",
    "runtime",
    "screen_recording",
    "signature",
    "skill",
    "worker",
];
const STATUSES: &[&str] = &["ok", "warn", "fail", "skip", "info"];
const DETAIL_KEYS: &[&str] = &[
    "code",
    "runtime",
    "nativeExecutable",
    "trusted",
    "stored",
    "captureAttempted",
    "passive",
    "simulated",
    "launched",
    "ready",
    "presentationReady",
    "readinessMode",
    "phase",
    "buildId",
    "sourceBuildId",
    "enforced",
    "testMode",
    "dockItems",
    "installed",
    "rollbackAvailable",
    "pendingRecovery",
    "cliLink",
];

fn label(value: &str) -> Option<&str> {
    (!value.is_empty()
        && value.len() <= 128
        && value
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || "._:-".contains(c)))
    .then_some(value)
}
fn safe_scalar(value: &Value) -> Option<Value> {
    match value {
        Value::Bool(_) | Value::Number(_) => Some(value.clone()),
        Value::String(text) => label(text).map(|text| json!(text)),
        _ => None,
    }
}
fn safe_label(value: Option<String>) -> Value {
    json!(value.as_deref().and_then(label))
}

fn check_row(check: &Value) -> Option<Value> {
    let id = check["id"].as_str().filter(|id| CHECKS.contains(id))?;
    let status = check["status"]
        .as_str()
        .filter(|status| STATUSES.contains(status))?;
    let mut row = Map::new();
    row.insert("id".into(), json!(id));
    row.insert("status".into(), json!(status));
    for &key in DETAIL_KEYS {
        if let Some(value) = check["detail"].get(key).and_then(safe_scalar) {
            row.insert(key.into(), value);
        }
    }
    Some(Value::Object(row))
}

fn count(report: &Value, id: &str, list: &str, key: &str) -> usize {
    report["checks"]
        .as_array()
        .and_then(|checks| checks.iter().find(|check| check["id"] == id))
        .and_then(|check| check["detail"][list].as_array())
        .map_or(0, |rows| rows.iter().filter(|row| row[key] == true).count())
}

/// Explicit selection only: `--trace`, or the configured trace and its rotated siblings.
fn trace_paths(args: &Arguments) -> Vec<PathBuf> {
    if let Some(paths) = args.options.get("trace") {
        return paths.iter().map(PathBuf::from).collect();
    }
    let Some(active) = std::env::var_os("MACOS_COMPUTER_USE_TRACE_FILE") else {
        return Vec::new();
    };
    let mut paths = vec![PathBuf::from(&active)];
    for index in 1..64 {
        let mut rotated = active.clone();
        rotated.push(format!(".{index}"));
        let rotated = PathBuf::from(rotated);
        if !rotated.exists() {
            break;
        }
        paths.push(rotated);
    }
    paths
}

fn manifest(args: &Arguments) -> Result<Value> {
    // Always passive and no-launch, whatever the caller passed: no prompt, capture or launch.
    let doctor_args = Arguments {
        command: "doctor".into(),
        positional: Vec::new(),
        options: [
            ("passive".to_owned(), Vec::new()),
            ("no-launch".to_owned(), Vec::new()),
        ]
        .into(),
    };
    let (report, exit) = runtime::doctor(&doctor_args)?;
    let checks: Vec<_> = report["checks"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(check_row)
        .collect();
    let app = runtime::app_path();
    let os = runtime::command("/usr/bin/sw_vers", &["-productVersion"])
        .ok()
        .map(|text| text.trim().to_owned());
    let telemetry = serde_json::to_value(mcu_telemetry::diagnostic_manifest(&trace_paths(args)))?;
    Ok(json!({
        "schemaVersion": SCHEMA_VERSION,
        "kind": "mcu-diagnostics",
        "generatedAt": safe_label(
            runtime::command("/bin/date", &["-u", "+%Y-%m-%dT%H:%M:%SZ"])
                .ok()
                .map(|text| text.trim().to_owned()),
        ),
        "version": env!("CARGO_PKG_VERSION"),
        "os": safe_label(os),
        "architecture": std::env::consts::ARCH,
        "layout": if runtime::enclosing_app().is_some() { "bundle" } else { "standalone" },
        "buildId": safe_label(runtime::bundle_build_id(&app).ok()),
        "sourceBuildId": safe_label(runtime::plist(&app, "MacOSComputerUseBuildID").ok()),
        "doctor": {"status": safe_label(report["status"].as_str().map(str::to_owned)), "exitCode": exit, "checks": checks},
        "counts": {
            "clientsRegistered": count(&report, "clients", "clients", "registered"),
            "skillsPresent": count(&report, "skill", "targets", "present"),
            "browsersRegistered": count(&report, "browsers", "browsers", "registered"),
        },
        "telemetry": telemetry,
    }))
}

pub fn run(args: &Arguments) -> Result<Value> {
    let manifest = manifest(args)?;
    let Some(out) = args.text("out") else {
        return Ok(manifest);
    };
    let path = Path::new(out);
    if out.is_empty() || fs::symlink_metadata(path).is_ok() {
        return Err(Failure::new(
            "output_exists",
            "--out must name a new file; nothing was overwritten",
            1,
        ));
    }
    let bytes = format!("{}\n", serde_json::to_string_pretty(&manifest)?).into_bytes();
    runtime::atomic_file(path, &bytes, false)?;
    Ok(json!({
        "path": path,
        "bytes": bytes.len(),
        "sha256": format!("{:x}", Sha256::digest(&bytes)),
    }))
}
