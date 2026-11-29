//! Run all 45 vm-workflow checks. The first 16 drive the public coordinator, rescue and
//! evaluation commands, which still execute Bun. The other 29 come from one run of the
//! artifact runner and are appended unchanged.
//!
//! Failure inventory, written before this runner: host execution taking the real lease;
//! added, dropped, reordered or duplicated rows; a refusal accepted on status alone; a child
//! inheriting the lease token; a native lookalike replacing a public command; an unbounded
//! child; a refusal that removes or replaces the live owner; a lease left behind; a stale
//! passing report surviving a failed run; a missing Bun skipping rows.
mod lease;

use crate::guest;
use anyhow::{Context, Result, bail, ensure};
use lease::Lease;
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{env, fs, io::Write, path::Path, process::Command, time::Duration};

/// Runs one child to completion within the bound. Returns its exit status and its stdout
/// followed by its stderr.
pub type Capture = fn(&mut Command, Duration) -> Result<(i32, String)>;
/// Supplies the artifact runner's report for a checkout. Without one, the runner starts
/// this driver's `e2e vm-workflow --artifacts-only`.
pub type ArtifactReport = fn(&Path) -> Result<Value>;

/// The executable behind every coordinator, rescue and evaluation command below.
pub const INTERPRETER: &str = "bun";
/// Commands in this suite that still execute [`INTERPRETER`].
pub const INTERPRETED_COMMANDS: usize = 16;
pub const ARTIFACT_CHECKS: usize = 29;

const CALL: Duration = Duration::from_secs(10);
/// Each artifact call carries its own ten-second bound inside the artifact runner.
const ARTIFACTS: Duration = Duration::from_secs(300);
const UNMANAGED: [&str; 8] = [
    "mcu-macos-14",
    "mcu-macos-15",
    "mcu-macos-26",
    "mcu-macos-27b",
    "mcu-macos-27-granted",
    "mcu-osworld2",
    "mcu-macarena",
    "99",
];

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Row {
    args: Vec<String>,
    exit: i32,
    output: String,
}

#[derive(Serialize)]
struct Report<'a> {
    outcome: &'a str,
    checks: usize,
    results: &'a [Row],
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

#[derive(Deserialize)]
struct Artifacts {
    outcome: String,
    checks: usize,
    results: Vec<Row>,
}

struct Checks<'a> {
    root: &'a Path,
    capture: Capture,
    rows: Vec<Row>,
}

impl Checks<'_> {
    fn expect(
        &mut self,
        args: &[&str],
        pattern: &str,
        succeeds: bool,
        env: &[(&str, &str)],
    ) -> Result<()> {
        let mut command = Command::new(INTERPRETER);
        command
            .args(args)
            .current_dir(self.root)
            .env("MCU_VM_LEASE", "")
            .envs(env.iter().copied());
        let name = args.join(" ");
        let (exit, output) =
            (self.capture)(&mut command, CALL).with_context(|| format!("{INTERPRETER} {name}"))?;
        let matched = Regex::new(pattern)?.is_match(&output);
        let failure = ((exit == 0) != succeeds || !matched).then(|| {
            format!("{INTERPRETER} {name}: expected /{pattern}/, got exit {exit}: {output}")
        });
        self.rows.push(Row {
            args: args.iter().map(|s| (*s).into()).collect(),
            exit,
            output,
        });
        match failure {
            Some(failure) => bail!(failure),
            None => Ok(()),
        }
    }

    fn refuse(&mut self, args: &[&str], pattern: &str) -> Result<()> {
        self.expect(args, pattern, false, &[])
    }

    fn coordinator(&mut self) -> Result<Lease> {
        self.expect(
            &["scripts/vm.ts", "help"],
            "No routine command creates",
            true,
            &[],
        )?;
        for name in UNMANAGED {
            self.refuse(
                &["scripts/vm-e2e.ts", "run", name, "native"],
                "Unmanaged VM",
            )?;
        }
        self.refuse(
            &["eval/runner.ts", "prepare-base", "--approved-vm"],
            "cloning is retired",
        )?;
        self.refuse(
            &["eval/runner.ts", "run", "--approved"],
            "VM-per-episode runs are forbidden",
        )?;
        self.refuse(&["scripts/vm.ts", "bench", "15"], "Unmanaged VM")?;
        self.refuse(
            &["scripts/vm-rescue.ts", "repair", "mcu-osworld2"],
            "Unmanaged VM",
        )?;
        self.expect(
            &["eval/runner.ts", "mock"],
            "Mock evaluation runs only inside a VM",
            false,
            &[("MACOS_COMPUTER_USE_E2E_VM", "")],
        )?;
        // A refusal above that had taken the lease would make this acquisition fail.
        let lease = Lease::acquire("guest E2E concurrency owner")?;
        self.refuse(&["scripts/vm.ts", "check"], "VM workflow is owned by")?;
        lease.verify("the refused check")?;
        self.refuse(&["scripts/vm.ts", "recover"], "Owner PID .* is alive")?;
        lease.verify("the refused recovery")?;
        Ok(lease)
    }

    fn artifacts(&mut self, lease: &Lease, report: Option<ArtifactReport>) -> Result<()> {
        let value = match report {
            Some(report) => report(self.root)?,
            None => {
                let mut command = Command::new(env::current_exe()?);
                command
                    .args([
                        "e2e",
                        "vm-workflow",
                        "--artifacts-only",
                        "--source-checkout",
                    ])
                    .arg(self.root)
                    .current_dir(self.root)
                    .env("MCU_VM_LEASE", &lease.token);
                let (exit, output) = (self.capture)(&mut command, ARTIFACTS)
                    .context("vm-workflow artifact checks")?;
                ensure!(
                    exit == 0,
                    "vm-workflow artifact checks exited {exit}: {output}"
                );
                // The report is the first value on stdout, which precedes stderr.
                serde_json::Deserializer::from_str(&output)
                    .into_iter()
                    .next()
                    .context("vm-workflow artifact checks printed no report")??
            }
        };
        let report: Artifacts =
            serde_json::from_value(value).context("vm-workflow artifact report")?;
        ensure!(
            report.outcome == "passed"
                && report.checks == ARTIFACT_CHECKS
                && report.results.len() == ARTIFACT_CHECKS,
            "vm-workflow artifact report: {} with {} checks and {} rows",
            report.outcome,
            report.checks,
            report.results.len()
        );
        self.rows.extend(report.results);
        Ok(())
    }

    fn all(&mut self, report: Option<ArtifactReport>) -> Result<()> {
        // The owner stays alive across the artifact checks, as it did in the original suite.
        let lease = self.coordinator()?;
        ensure!(
            self.rows.len() == INTERPRETED_COMMANDS,
            "expected {INTERPRETED_COMMANDS} coordinator checks, ran {}",
            self.rows.len()
        );
        self.artifacts(&lease, report)?;
        lease.release()
    }
}

/// Replace the published report in one step, with the bytes the original suite wrote.
fn publish(directory: &Path, report: &Report) -> Result<()> {
    let pending = directory.join(format!(".result.json.{}", std::process::id()));
    let written = fs::File::create(&pending)
        .and_then(|mut file| file.write_all(&serde_json::to_vec_pretty(report)?))
        .and_then(|()| fs::rename(&pending, directory.join("result.json")));
    if written.is_err() {
        let _ = fs::remove_file(&pending);
    }
    written.context("publishing the vm-workflow report")
}

pub fn run(root: &Path, capture: Capture, artifacts: Option<ArtifactReport>) -> Result<()> {
    guest::require_vm("vm-workflow")?;
    let directory = root.join("artifacts/vm-workflow");
    fs::create_dir_all(&directory)?;
    let mut checks = Checks {
        root,
        capture,
        rows: Vec::new(),
    };
    let result = checks.all(artifacts);
    let report = Report {
        outcome: if result.is_ok() { "passed" } else { "failed" },
        checks: checks.rows.len(),
        results: &checks.rows,
        error: result.as_ref().err().map(|error| format!("{error:#}")),
    };
    publish(&directory, &report)?;
    println!("{}", serde_json::to_string(&report)?);
    result
}
