//! Run the workflow-maintenance obligation against the staged developer commands.
//! Every check spawns the entry point a developer uses and reads its effect back
//! through Git, the filesystem or a separate tool. Coordinator actions go to the
//! public native launcher, guest command lines are rendered by the driver, and each
//! rescue's guest half runs the staged driver. None of the frozen checks starts Bun.
//! One control outside them keeps a guest from an older session, which exports
//! through its staged Bun forwarder; it runs only when Bun is on PATH.
mod helper_cache;
mod plans;
mod process;
mod rescue;
mod retirement;
mod tart_stub;
mod timeout;

use crate::guest;
use anyhow::{Context, Result, ensure};
use process::{DEVELOPER, Output, SUPERVISED, capture};
use regex::Regex;
use serde_json::{Value, json};
use std::{
    env,
    ffi::OsString,
    fs,
    os::unix::fs::PermissionsExt,
    path::{Path, PathBuf},
    process::Command,
};

// The public native entry for VM coordinator actions. `scripts/vm.ts` hands verify,
// maintain and rescue-artifacts to this same launcher, so calling it directly leaves
// the driver's work unchanged and takes the Bun process out of the path.
const COORDINATOR: &str = "scripts/mcu-dev";

// The frozen suite records 26 checks: 15 coordinator calls, the failed helper
// compile, three deadline commands and seven rescues.
const FROZEN_CHECKS: usize = 26;

struct Suite {
    project: PathBuf,
    driver: PathBuf,
    bun: PathBuf,
    sandbox: PathBuf,
    fixture: PathBuf,
    artifact: PathBuf,
    records: Vec<Value>,
    readbacks: Vec<Value>,
    // One entry for each place this run handed Bun to something, written there.
    bun_uses: Vec<Value>,
    // Scenarios outside the frozen checks, each with what it observed or why it did not run.
    controls: Vec<Value>,
}

fn text(path: &Path) -> Result<String> {
    Ok(path
        .to_str()
        .with_context(|| format!("path is not UTF-8: {}", path.display()))?
        .to_owned())
}

fn matches(pattern: &str, haystack: &str) -> Result<bool> {
    Ok(Regex::new(pattern)?.is_match(haystack))
}

fn suites(plan: &Value) -> Result<Vec<&str>> {
    plan["suites"]
        .as_array()
        .context("plan has no suites")?
        .iter()
        .map(|name| name.as_str().context("suite name is not text"))
        .collect()
}

fn executable(path: &Path) -> bool {
    fs::metadata(path).is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
}

// Only the older-guest control needs this: such a guest exports through the forwarder
// its session staged beside Bun. The staged tool is on PATH, where the guest
// coordinator puts it.
fn bun() -> Result<PathBuf> {
    let found = env::split_paths(&env::var_os("PATH").context("PATH is unset")?)
        .map(|directory| directory.join("bun"))
        .find(|candidate| executable(candidate))
        .context(
            "Bun is not on PATH; only a guest left by an older session needs it, to run \
             scripts/vm-artifacts.ts",
        )?;
    Ok(found.canonicalize()?)
}

impl Suite {
    fn search_path(&self, first: &Path) -> Result<OsString> {
        let mut path = first.as_os_str().to_owned();
        path.push(":");
        path.push(env::var_os("PATH").context("PATH is unset")?);
        Ok(path)
    }

    fn git(&self, args: &[&str]) -> Result<String> {
        let result = capture(
            Command::new("git").args(args).current_dir(&self.fixture),
            DEVELOPER,
        )?;
        ensure!(result.exit == 0, "git {args:?}: {}", result.text());
        Ok(result.stdout)
    }

    /// `scripts/mcu-dev vm ARGS` against the synthetic repository. A refusal must
    /// exit non-zero and match the frozen pattern; anything else must exit zero.
    fn cli(
        &mut self,
        args: &[&str],
        refusal: Option<&str>,
        extra: &[(&str, OsString)],
    ) -> Result<String> {
        let mut command = Command::new(self.project.join(COORDINATOR));
        command
            .arg("vm")
            .args(args)
            .current_dir(&self.project)
            .env("MCU_WORKFLOW_TEST_ROOT", &self.fixture)
            .env("MCU_VM_LEASE", "");
        for (key, value) in extra {
            command.env(key, value);
        }
        let result = capture(&mut command, DEVELOPER)?;
        let output = result.text();
        ensure!(
            (result.exit == 0) == refusal.is_none(),
            "{args:?} exited {}\n{output}",
            result.exit
        );
        if let Some(pattern) = refusal {
            ensure!(
                matches(pattern, &output)?,
                "{args:?} did not report /{pattern}/\n{output}"
            );
        }
        self.records.push(json!({
            "args": args,
            "exit": result.exit,
            "stdout": result.stdout,
            "stderr": result.stderr,
            "output": output,
        }));
        Ok(output)
    }

    // The frozen suite parsed stdout and stderr together, so a plan that also
    // writes diagnostics is a failure here too.
    fn plan(&mut self, args: &[&str]) -> Result<Value> {
        let output = self.cli(args, None, &[])?;
        serde_json::from_str(&output)
            .with_context(|| format!("{args:?} did not print exactly one JSON document: {output}"))
    }

    /// One timeout or rescue command. It is recorded before its assertions run,
    /// as the frozen suite recorded it.
    fn supervised(&mut self, args: &[String], extra: &[(&str, OsString)]) -> Result<Output> {
        let result = self.unrecorded(args, extra)?;
        self.records
            .push(json!({"args": args, "exit": result.exit, "output": result.text()}));
        Ok(result)
    }

    /// The same launch for a control, which is not one of the frozen checks.
    fn unrecorded(&self, args: &[String], extra: &[(&str, OsString)]) -> Result<Output> {
        let (program, rest) = args.split_first().context("empty command")?;
        let mut command = Command::new(program);
        command
            .args(rest)
            .current_dir(&self.project)
            .env("MCU_VM_LEASE", "");
        for (key, value) in extra {
            command.env(key, value);
        }
        capture(&mut command, SUPERVISED)
    }

    fn readback(&mut self, name: &str, observed: Value) {
        self.readbacks
            .push(json!({"name": name, "observed": observed}));
    }

    fn exercise(&mut self) -> Result<Vec<Value>> {
        plans::verify(self)?;
        retirement::verify(self)?;
        let events = helper_cache::verify(self)?;
        timeout::verify(self)?;
        rescue::verify(self)?;
        ensure!(
            self.records.len() == FROZEN_CHECKS,
            "recorded {} checks, the frozen suite records {FROZEN_CHECKS}",
            self.records.len()
        );
        Ok(events)
    }
}

pub fn run(root: &Path) -> Result<()> {
    guest::require_vm("workflow-maintenance")?;
    let artifact = root.join("artifacts/workflow-maintenance");
    fs::create_dir_all(&artifact)?;
    let holder = tempfile::Builder::new()
        .prefix("mcu-workflow-maintenance-")
        .tempdir()?;
    let sandbox = holder.path().canonicalize()?;
    let fixture = sandbox.join("main");
    fs::create_dir(&fixture)?;
    let mut suite = Suite {
        project: root.to_owned(),
        driver: root.join("dist/mcu-dev"),
        bun: PathBuf::new(),
        sandbox,
        fixture,
        artifact: artifact.clone(),
        records: Vec::new(),
        readbacks: Vec::new(),
        bun_uses: Vec::new(),
        controls: Vec::new(),
    };
    let verdict = suite.exercise();
    let removed = holder.close().context("removing the workflow sandbox");
    let verdict = verdict.and_then(|events| removed.map(|()| events));
    let checks = suite.records.len();
    let mut report = json!({
        "runner": "mcu-dev e2e workflow-maintenance",
        "coordinator": "scripts/mcu-dev vm",
        "renderer": "dist/mcu-dev suite-command render",
        "bunUses": suite.bun_uses,
        "controls": suite.controls,
        "results": suite.records,
        "readbacks": suite.readbacks,
    });
    match &verdict {
        Ok(events) => {
            report["outcome"] = json!("passed");
            report["checks"] = json!(checks);
            report["helperEvents"] = json!(events);
        }
        Err(error) => {
            report["outcome"] = json!("failed");
            report["failure"] = json!(format!("{error:#}"));
        }
    }
    guest::publish(&artifact, &report)?;
    verdict?;
    println!(
        "{}",
        json!({"outcome": "passed", "checks": checks, "artifact": artifact})
    );
    Ok(())
}
