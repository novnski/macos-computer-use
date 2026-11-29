//! Publish the VM coordinator's recorded results after the artifact verification handshake.
use crate::vm_result_log::{Scan, read_marker, space};
use anyhow::{Context, Result, ensure};
use indexmap::IndexMap;
use serde::{Deserialize, Serialize};
use serde_json::{Number, Value};
use std::{
    collections::HashMap,
    fs,
    io::{self, Write},
    os::unix::fs::{MetadataExt, PermissionsExt},
    path::Path,
};

const INFRA: &[&str] = &[
    "build-accounting",
    "workflow-maintenance",
    "workflow-prepared",
    "workflow-benchmark",
    "vm-workflow",
    "benchmark-iteration",
    "retained-contracts",
    "eval-spend",
];
const PRODUCTION_RUST: &[&str] = &[
    "rust-native-batch-transport",
    "rust-production",
    "rust-perception",
    "rust-distribution",
    "rust-startup-install-admission",
    "rust-cli-session-enrollment",
    "rust-release-performance",
    "rust-distribution-installers",
    "rust-operator-ui",
    "rust-native-compatibility",
    "rust-desktop-surfaces",
    "rust-dock-role-policy",
    "rust-structured-actions",
    "rust-saved-workflows",
    "rust-telemetry",
];
#[derive(Deserialize)]
struct Legacy {
    legacy: String,
}
#[derive(Deserialize)]
struct Inventory {
    scope: IndexMap<String, Value>,
    coverage: Vec<Legacy>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Request {
    vm: String,
    runtime: String,
    names: Vec<String>,
    commands: HashMap<String, String>,
    ordinary: Vec<String>,
    inventory: Inventory,
    foreground_required: bool,
    phases: Vec<IndexMap<String, Value>>,
    scan: Scan,
    artifact_verification_error: Option<String>,
}
impl Request {
    fn surface(&self, name: &str) -> &'static str {
        if INFRA.contains(&name) {
            "infrastructure"
        } else if self.runtime == "legacy-baseline"
            || matches!(name, "bench" | "legacy-baseline-verification")
            || name
                .strip_prefix("legacy-baseline-")
                .is_some_and(|s| self.inventory.coverage.iter().any(|r| r.legacy == s))
        {
            "legacy-baseline"
        } else if name.starts_with("rust-") && !PRODUCTION_RUST.contains(&name) {
            "migration-probe"
        } else {
            "production"
        }
    }
}
fn number(s: Option<&str>) -> f64 {
    let Some(s) = s else { return f64::NAN };
    let s = s.trim_matches(space);
    match s {
        "" => return 0.0,
        "Infinity" | "+Infinity" => return f64::INFINITY,
        "-Infinity" => return f64::NEG_INFINITY,
        _ => {}
    }
    let radix = match s.as_bytes().get(..2) {
        Some(b"0x" | b"0X") => 16,
        Some(b"0b" | b"0B") => 2,
        Some(b"0o" | b"0O") => 8,
        _ => 0,
    };
    if radix != 0 {
        let digits = &s[2..];
        if digits.is_empty() {
            return f64::NAN;
        }
        return digits
            .chars()
            .try_fold(0.0, |sum, c| {
                c.to_digit(radix)
                    .map(|n| sum * f64::from(radix) + f64::from(n))
            })
            .unwrap_or(f64::NAN);
    }
    if !s
        .bytes()
        .all(|b| b.is_ascii_digit() || b".+-eE".contains(&b))
    {
        return f64::NAN;
    }
    s.parse().unwrap_or(f64::NAN)
}
fn as_json(n: f64) -> Option<Number> {
    if n.fract() == 0.0 && n.abs() <= 9_007_199_254_740_991.0 {
        Some(Number::from(n as i64))
    } else {
        Number::from_f64(n)
    }
}
fn console_number(n: f64) -> String {
    if n == 0.0 {
        return "0".into();
    }
    if n.is_infinite() {
        return if n.is_sign_negative() {
            "-Infinity"
        } else {
            "Infinity"
        }
        .into();
    }
    if n.is_finite() && (n.abs() < 1e-6 || n.abs() >= 1e21) {
        let out = format!("{n:e}");
        return if n.abs() >= 1e21 {
            out.replace('e', "e+")
        } else {
            out
        };
    }
    n.to_string()
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Row<'a> {
    name: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    suite: Option<&'a str>,
    valid: bool,
    exit: Option<Number>,
    seconds: Option<Number>,
    #[serde(skip_serializing_if = "Option::is_none")]
    reported_outcome: Option<&'a str>,
    surface: &'static str,
    runtime: &'static str,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Summary<'a> {
    vm: &'a str,
    outcome: &'static str,
    runtime: &'a str,
    rust_acceptance: bool,
    release_acceptance: bool,
    full_ordinary_matrix: bool,
    scope: &'a IndexMap<String, Value>,
    complete: bool,
    foreground_policy_cleanup: &'a str,
    artifact_export_exit: Option<Number>,
    phases: &'a [IndexMap<String, Value>],
    artifact_host_verified: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    artifact_verification_error: Option<&'a str>,
    expected_suites: &'a [String],
    results: Vec<Row<'a>>,
}
pub(super) fn publish(dir: &Path) -> Result<u8> {
    let req: Request =
        serde_json::from_reader(io::stdin().lock()).context("invalid VM report inputs")?;
    ensure!(
        matches!(req.runtime.as_str(), "rust" | "legacy-baseline"),
        "unknown VM runtime"
    );
    ensure!(
        !req.names.is_empty()
            && req.names.iter().all(|n| req.commands.contains_key(n))
            && !req.ordinary.is_empty(),
        "invalid suite selection"
    );
    let cleanup = if req.foreground_required {
        read_marker(&dir.join("foreground-policy-cleanup.exit")).unwrap_or_else(|| "missing".into())
    } else {
        "not_applicable".into()
    };
    let verified = req.scan.artifact_export_exit == Some(0.0)
        && req
            .artifact_verification_error
            .as_deref()
            .is_none_or(str::is_empty);
    let mut complete = verified
        && (!req.foreground_required || cleanup == "0")
        && req.scan.rows.len() == req.names.len();
    let mut passed = true;
    let mut failed = false;
    let mut blocked = false;
    let mut results = Vec::new();
    let mut diagnostics = Vec::new();
    for (index, item) in req.scan.rows.iter().enumerate() {
        let mut parts = item.line.split(' ');
        let name = parts.next().unwrap_or("");
        let ex = parts.next();
        let duration = parts.next();
        let digit = |s: Option<&str>| {
            s.is_some_and(|s| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit()))
        };
        let valid = !name.is_empty()
            && !name.chars().any(space)
            && digit(ex)
            && digit(duration)
            && parts.next().is_none();
        let exit = number(ex);
        let seconds = number(duration);
        let reported = item.reported_outcome.as_deref();
        complete &= valid
            && req.names.get(index).is_some_and(|s| s == name)
            && exit.is_finite()
            && exit.fract() == 0.0
            && exit >= 0.0
            && seconds.is_finite()
            && seconds >= 0.0;
        passed &= exit == 0.0 && reported.is_none_or(|s| s == "passed");
        blocked |= reported == Some("blocked");
        failed |= reported != Some("blocked")
            && (exit != 0.0 || matches!(reported, Some("failed" | "skipped")));
        let surface = req.surface(name);
        results.push(Row {
            name,
            suite: req.commands.get(name).map(String::as_str),
            valid,
            exit: as_json(exit),
            seconds: as_json(seconds),
            reported_outcome: reported,
            surface,
            runtime: if surface == "legacy-baseline" {
                "legacy-baseline"
            } else {
                "rust"
            },
        });
        diagnostics.push(format!(
            "{name}: exit {} ({}s)",
            console_number(exit),
            console_number(seconds)
        ));
    }
    passed &= complete;
    failed |= !complete;
    let (outcome, code) = if passed {
        ("passed", 0)
    } else if !failed && blocked {
        ("blocked", 2)
    } else {
        ("failed", 1)
    };
    let full = req.ordinary.iter().all(|n| req.names.contains(n));
    let accept = passed
        && results.iter().any(|r| r.surface == "production")
        && results.iter().all(|r| r.runtime != "legacy-baseline");
    let report = Summary {
        vm: &req.vm,
        outcome,
        runtime: &req.runtime,
        rust_acceptance: accept,
        release_acceptance: accept && full,
        full_ordinary_matrix: full,
        scope: &req.inventory.scope,
        complete,
        foreground_policy_cleanup: &cleanup,
        artifact_export_exit: req.scan.artifact_export_exit.and_then(as_json),
        phases: &req.phases,
        artifact_host_verified: verified,
        artifact_verification_error: req.artifact_verification_error.as_deref(),
        expected_suites: &req.names,
        results,
    };
    let path = dir.join("summary.json");
    let mut file = tempfile::Builder::new()
        .permissions(fs::Permissions::from_mode(0o666))
        .tempfile_in(dir)?;
    if let Ok(m) = fs::symlink_metadata(&path)
        && m.is_file()
    {
        file.as_file()
            .set_permissions(fs::Permissions::from_mode(m.mode() & 0o777))?;
    }
    file.write_all(&serde_json::to_vec_pretty(&report)?)?;
    file.persist(&path)?;
    for line in diagnostics {
        println!("{line}");
    }
    println!("{}", path.display());
    Ok(code)
}
