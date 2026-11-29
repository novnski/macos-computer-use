//! Subprocess suite of the offline benchmark iteration controller, run only in a test VM.
//! It drives `scripts/mcu-dev eval-iteration` against a synthetic 15-task fixture and reads
//! every result back from disk. No model, worker, UI or supplied command runs.
//!
//! This is the native form of `e2e/benchmark-iteration.ts` with its audit and stopping modules:
//! the same fixture, the same commands in the same order and the same 21 checks. It shares no
//! code with the controller. The digest and the file hashes it compares with are computed here,
//! in `oracle`, with the system `shasum`.
//!
//! One fixture value differs. The supplied command that must never run was a Bun one-liner
//! writing `must-not-exist`; here it is `/usr/bin/touch` of the same file, so no JavaScript
//! runtime is needed. The check is unchanged: the file must not exist afterwards.
//!
//! Failure contracts, written before the controller:
//! - A plan cannot be overwritten, tampered with, or resumed against a different plan.
//! - Duplicate/unknown task results and mismatched round identities fail before a checkpoint.
//! - Smoke selects only catalog tasks and stable prior-pass canaries; it cannot establish plateau.
//! - A recovered tool error cannot become a product cause; terminal correlated evidence can.
//! - Runner/infrastructure evidence is excluded from valid scores and interrupts iteration.
//! - Partial/incompatible rounds cannot establish plateau; score and latency must both flatten.
//! - Watcher log rewrites cannot silently lose events; resume consumes complete new lines once.
//! - Commands remain data: a malicious supplied command is never invoked.
//! - RM-084 sparse stalls latch attention without fabricating a failed result or cause.
//! - Unknown trace payloads never enter artifacts; explicit report modes must match the plan.
//! - Baseline runner rows are not canaries or valid pairs; history cannot repeat this round.
//! - Threshold changes cannot establish plateau; source hashes pin exact UTF-8 bytes.
mod audit;
mod oracle;
mod rounds;
mod stopping;
mod watcher;

use crate::guest;
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::{
    fs,
    path::{Path, PathBuf},
    process::{Command, Stdio},
};

const SUITE: &str = "benchmark-iteration";

/// `assert.equal(left, right)` with both values in the message. Each side is evaluated once.
macro_rules! same {
    ($left:expr, $right:expr) => {
        match (&$left, &$right) {
            (left, right) => anyhow::ensure!(
                left == right,
                "{} is {:?}, not {:?}",
                stringify!($left),
                left,
                right
            ),
        }
    };
}
pub(crate) use same;

/// The fixture workspace, the controller under test and the checks that held so far.
pub(crate) struct Suite {
    pub workspace: PathBuf,
    pub cli: PathBuf,
    pub checks: Vec<String>,
    pub request: Value,
    pub rows: Vec<Value>,
    /// The request file every `plan` call reads.
    pub input: String,
}

/// `{ ...base, ...patch }`.
pub(crate) fn with(base: &Value, patch: Value) -> Value {
    let mut merged = base.clone();
    if let (Some(target), Value::Object(patch)) = (merged.as_object_mut(), patch) {
        target.extend(patch);
    }
    merged
}

/// `{ ...base, key: undefined }`, which `JSON.stringify` leaves out.
pub(crate) fn without(base: &Value, key: &str) -> Value {
    let mut copy = base.clone();
    if let Some(target) = copy.as_object_mut() {
        target.remove(key);
    }
    copy
}

pub(crate) fn items(value: &Value) -> Result<&Vec<Value>> {
    value
        .as_array()
        .with_context(|| format!("expected a list, found {value}"))
}

pub(crate) fn text(value: &Value) -> Result<&str> {
    value
        .as_str()
        .with_context(|| format!("expected text, found {value}"))
}

/// `family/task` of a row.
pub(crate) fn task_key(row: &Value) -> Result<String> {
    Ok(format!("{}/{}", text(&row["family"])?, text(&row["task"])?))
}

pub(crate) fn key(index: usize) -> String {
    format!("macarena/task-{index:02}")
}

/// Traces as the frozen suite writes them: one JSON line each, joined without a final newline.
pub(crate) fn lines(traces: &[Value]) -> Result<String> {
    let lines: Vec<String> = traces
        .iter()
        .map(serde_json::to_string)
        .collect::<serde_json::Result<_>>()?;
    Ok(lines.join("\n"))
}

pub(crate) fn refs(args: &[String]) -> Vec<&str> {
    args.iter().map(String::as_str).collect()
}

impl Suite {
    /// `resolve(workspace, name)`.
    pub fn path(&self, name: &str) -> String {
        self.workspace.join(name).to_string_lossy().into_owned()
    }

    /// Writes a value as the frozen suite does: two-space JSON and a final newline.
    pub fn json(&self, path: &str, value: &Value) -> Result<()> {
        let mut text = serde_json::to_string_pretty(value)?;
        text.push('\n');
        fs::write(path, text).with_context(|| format!("writing {path}"))
    }

    pub fn read(&self, path: &str) -> Result<Value> {
        let bytes = fs::read(path).with_context(|| format!("reading {path}"))?;
        serde_json::from_slice(&bytes).with_context(|| format!("parsing {path}"))
    }

    fn call(&self, args: &[&str], wanted: bool) -> Result<()> {
        // PATH plus the launcher's switch for the VM's prebuilt driver. Nothing else.
        let output = Command::new(&self.cli)
            .arg("eval-iteration")
            .args(args)
            .current_dir(&self.workspace)
            .env_clear()
            .env("PATH", std::env::var_os("PATH").unwrap_or_default())
            .env("MACOS_COMPUTER_USE_E2E_VM", "1")
            .stdin(Stdio::null())
            .output()
            .with_context(|| format!("starting {}", self.cli.display()))?;
        ensure!(
            output.status.success() == wanted,
            "{}\n{}\n{}",
            args.join(" "),
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
        Ok(())
    }

    /// The controller must exit 0.
    pub fn ok(&self, args: &[&str]) -> Result<()> {
        self.call(args, true)
    }

    /// The controller must refuse.
    pub fn refused(&self, args: &[&str]) -> Result<()> {
        self.call(args, false)
    }

    pub fn check(&mut self, name: &str) {
        self.checks.push(name.to_owned());
    }
}

fn scenarios(suite: &mut Suite) -> Result<Value> {
    let smoke = rounds::smoke(suite)?;
    watcher::verify(suite, &smoke)?;
    let history = stopping::verify(suite)?;
    audit::verify(suite)?;
    rounds::pinning(suite, &smoke, &history)?;
    Ok(json!({
        "planDigest": smoke.plan["digest"],
        "analysis": format!("{}/analysis.json", smoke.analyzed),
        "plateau": history[2],
    }))
}

pub fn run(root: &Path) -> Result<()> {
    guest::require_vm(SUITE)?;
    let output = root.join("artifacts").join(SUITE);
    fs::create_dir_all(&output)?;
    let workspace = tempfile::Builder::new()
        .prefix("fixtures-")
        .tempdir_in(&output)?
        .keep();
    guest::publish(
        &output,
        &json!({"ok": false, "status": "running", "workspace": workspace}),
    )?;
    let cli = root.join("scripts/mcu-dev");
    ensure!(cli.is_file(), "{} is missing", cli.display());
    let mut suite = Suite {
        workspace,
        cli,
        checks: Vec::new(),
        request: Value::Null,
        rows: Vec::new(),
        input: String::new(),
    };
    suite.input = suite.path("request.json");
    let outcome = scenarios(&mut suite).and_then(|details| {
        ensure!(
            suite.checks.len() == 21,
            "{} checks held, not the 21 of the suite",
            suite.checks.len()
        );
        Ok(details)
    });
    let mut result = json!({
        "ok": outcome.is_ok(),
        "runner": "native",
        "checks": suite.checks,
        "workspace": suite.workspace,
        "cli": suite.cli,
    });
    match &outcome {
        Ok(details) => result = with(&result, details.clone()),
        Err(error) => result["error"] = json!(format!("{error:#}")),
    }
    guest::publish(&output, &result)?;
    outcome?;
    let listed: Vec<String> = suite
        .checks
        .iter()
        .map(|check| format!("- {check}"))
        .collect();
    fs::write(
        output.join("result.md"),
        format!(
            "# Benchmark iteration synthetic E2E\n\nPASS {} scenarios. Fixture: {}\n\n{}\n\nNo live lab, UI, worker, API call or supplied command ran.\n",
            suite.checks.len(),
            suite.workspace.display(),
            listed.join("\n")
        ),
    )?;
    println!(
        "PASS benchmark-iteration: {} scenarios; {}/result.json",
        suite.checks.len(),
        output.display()
    );
    Ok(())
}
