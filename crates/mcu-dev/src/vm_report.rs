//! Publish the VM coordinator's recorded results after the artifact verification handshake.
use crate::vm_result_log::{Scan, collect, read_marker, space};
use anyhow::{Context, Result, ensure};
use indexmap::IndexMap;
use serde::{Deserialize, Serialize};
use serde_json::{Value, value::RawValue};
use std::{
    fs,
    io::{self, BufRead, Write},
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
    launches: Vec<String>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Verified {
    phases: Vec<IndexMap<String, Value>>,
    artifact_verification_error: Option<String>,
}
impl Request {
    fn surface(&self, inventory: &Inventory, name: &str) -> &'static str {
        if INFRA.contains(&name) {
            "infrastructure"
        } else if self.runtime == "legacy-baseline"
            || matches!(name, "bench" | "legacy-baseline-verification")
            || name
                .strip_prefix("legacy-baseline-")
                .is_some_and(|s| inventory.coverage.iter().any(|r| r.legacy == s))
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
    let radix: u32 = match s.as_bytes().get(..2) {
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
        let width = radix.trailing_zeros();
        let mut bits = 0usize;
        let mut top = 0u64;
        let mut round = false;
        let mut sticky = false;
        for ch in digits.chars() {
            let Some(digit) = ch.to_digit(radix) else {
                return f64::NAN;
            };
            for shift in (0..width).rev() {
                let bit = (digit >> shift) & 1;
                if bits == 0 && bit == 0 {
                    continue;
                }
                bits += 1;
                match bits {
                    1..=53 => top = (top << 1) | u64::from(bit),
                    54 => round = bit != 0,
                    _ => sticky |= bit != 0,
                }
            }
        }
        if bits > 1024 {
            return f64::INFINITY;
        }
        if round && (sticky || top & 1 != 0) {
            top += 1;
        }
        return top as f64 * 2f64.powi(bits.saturating_sub(53) as i32);
    }
    if !s
        .bytes()
        .all(|b| b.is_ascii_digit() || b".+-eE".contains(&b))
    {
        return f64::NAN;
    }
    s.parse().unwrap_or(f64::NAN)
}
// JSON.stringify uses decimal notation for integral Numbers below 1e21,
// including rounded values beyond 2^53. Retain the same public spelling.
fn as_json(n: f64) -> Option<Box<RawValue>> {
    n.is_finite()
        .then(|| RawValue::from_string(console_number(n)).expect("finite JS number"))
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
    exit: Option<Box<RawValue>>,
    seconds: Option<Box<RawValue>>,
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
    artifact_export_exit: Option<Box<RawValue>>,
    phases: &'a [IndexMap<String, Value>],
    artifact_host_verified: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    artifact_verification_error: Option<&'a str>,
    expected_suites: &'a [String],
    results: Vec<Row<'a>>,
}
fn receive<T: serde::de::DeserializeOwned>(input: &mut impl BufRead) -> Result<T> {
    let mut line = String::new();
    ensure!(
        input.read_line(&mut line)? != 0,
        "VM report coordinator disconnected"
    );
    Ok(serde_json::from_str(&line)?)
}
fn verified_directory(dir: &Path) -> Result<()> {
    let receipt: Value = serde_json::from_slice(&fs::read(dir.join("artifacts-verified.json"))?)?;
    let (digest, _) = crate::preparation_inputs::file_hash(&dir.join("artifacts.json"), false)?;
    ensure!(
        receipt["version"] == 1 && receipt["manifestSha256"] == digest,
        "artifact verification receipt mismatch"
    );
    ensure!(
        fs::read_to_string(dir.join("artifact-acknowledge.log"))?.trim()
            == "artifact acknowledgement complete; pending marker cleared and synced",
        "missing guest acknowledgement"
    );
    Ok(())
}
pub(super) fn run(dir: &Path) -> Result<u8> {
    let display_dir = std::path::absolute(dir)?;
    let dir = display_dir.canonicalize()?;
    let identity = fs::metadata(&dir)?;
    let mut input = io::stdin().lock();
    let req: Request = receive(&mut input).context("invalid VM report context")?;
    let scan = collect(&dir)?;
    println!(
        "{}",
        serde_json::to_string(&scan.artifact_export_exit.and_then(as_json))?
    );
    io::stdout().flush()?;
    let mut verification: Verified =
        receive(&mut input).context("missing VM artifact verification result")?;
    if scan.artifact_export_exit == Some(0.0)
        && verification
            .artifact_verification_error
            .as_deref()
            .is_none_or(str::is_empty)
        && let Err(e) = verified_directory(&dir)
    {
        verification.artifact_verification_error = Some(format!("artifact verification: {e:#}"));
    }
    let current = fs::metadata(&display_dir)?;
    ensure!(
        current.dev() == identity.dev() && current.ino() == identity.ino(),
        "VM exchange directory changed during verification"
    );
    publish(&dir, &display_dir, req, scan, verification)
}
fn publish(
    dir: &Path,
    display_dir: &Path,
    req: Request,
    scan: Scan,
    verification: Verified,
) -> Result<u8> {
    ensure!(
        matches!(req.runtime.as_str(), "rust" | "legacy-baseline"),
        "unknown VM runtime"
    );
    let (commands, ordinary) = crate::selection::reporting_suites()?;
    let inventory: Inventory = serde_json::from_slice(include_bytes!(
        "../../../contracts/verification/retained-suites.json"
    ))?;
    ensure!(
        req.vm == "mcu-macos-27"
            && !req.names.is_empty()
            && req.names.len() == req.launches.len()
            && req
                .names
                .iter()
                .zip(&req.launches)
                .all(|(n, c)| commands.get(n) == Some(c)),
        "launch commands do not match the prepared suite registry"
    );
    let foreground_required = req.runtime == "rust"
        && req.names.iter().any(|s| {
            matches!(
                s.as_str(),
                "native-actions" | "system-ui" | "agent-desk-guard"
            )
        });
    let cleanup = if foreground_required {
        read_marker(&dir.join("foreground-policy-cleanup.exit")).unwrap_or_else(|| "missing".into())
    } else {
        "not_applicable".into()
    };
    let verified = scan.artifact_export_exit == Some(0.0)
        && verification
            .artifact_verification_error
            .as_deref()
            .is_none_or(str::is_empty);
    let mut complete =
        verified && (!foreground_required || cleanup == "0") && scan.rows.len() == req.names.len();
    let mut passed = true;
    let mut failed = false;
    let mut blocked = false;
    let mut results = Vec::new();
    let mut diagnostics = Vec::new();
    for (index, item) in scan.rows.iter().enumerate() {
        let mut parts = item.line.split(' ');
        let name = parts.next().unwrap_or("");
        let ex = parts.next();
        let duration = parts.next();
        let digit = |s: Option<&str>| {
            s.is_some_and(|s| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit()))
        };
        let valid = !item.invalid_log
            && !name.is_empty()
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
        let surface = req.surface(&inventory, name);
        results.push(Row {
            name,
            suite: commands.get(name).map(String::as_str),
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
    let full = ordinary.iter().all(|n| req.names.contains(n));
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
        scope: &inventory.scope,
        complete,
        foreground_policy_cleanup: &cleanup,
        artifact_export_exit: scan.artifact_export_exit.and_then(as_json),
        phases: &verification.phases,
        artifact_host_verified: verified,
        artifact_verification_error: verification.artifact_verification_error.as_deref(),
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
    println!("{}", display_dir.join("summary.json").display());
    Ok(code)
}
