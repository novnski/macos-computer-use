//! Run the workflow-maintenance obligation against the staged developer commands.
//! Every check spawns the entry point a developer uses and reads its effect back
//! through Git, the filesystem or a separate tool. The coordinator entry, rescue
//! launcher and guest command rendering are still Bun scripts, so Bun is required
//! and reported in the result until those move.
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

const BUN_ENTRY_POINTS: [&str; 4] = [
    "scripts/vm.ts verify --plan | maintain | rescue-artifacts (coordinator entry)",
    "scripts/vm-artifact-rescue.ts (rescue launcher behind vm.ts)",
    "scripts/vm-artifacts.ts export | acknowledge (guest forwarder to dist/mcu-dev artifacts)",
    "scripts/vm-e2e-suites.ts boundedSuiteCommand (guest command rendering)",
];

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

// The frozen suite reused the Bun that was running it. A native runner has to find
// the same staged tool on PATH, where the guest coordinator puts it.
fn bun() -> Result<PathBuf> {
    let found = env::split_paths(&env::var_os("PATH").context("PATH is unset")?)
        .map(|directory| directory.join("bun"))
        .find(|candidate| executable(candidate))
        .context(
            "workflow-maintenance needs Bun on PATH: scripts/vm.ts, the rescue launcher and \
             guest command rendering are not native yet",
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

    /// `bun scripts/vm.ts ARGS` against the synthetic repository. A refusal must
    /// exit non-zero and match the frozen pattern; anything else must exit zero.
    fn cli(
        &mut self,
        args: &[&str],
        refusal: Option<&str>,
        extra: &[(&str, OsString)],
    ) -> Result<String> {
        let mut command = Command::new(&self.bun);
        command
            .arg(self.project.join("scripts/vm.ts"))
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
        let (program, rest) = args.split_first().context("empty command")?;
        let mut command = Command::new(program);
        command
            .args(rest)
            .current_dir(&self.project)
            .env("MCU_VM_LEASE", "");
        for (key, value) in extra {
            command.env(key, value);
        }
        let result = capture(&mut command, SUPERVISED)?;
        self.records
            .push(json!({"args": args, "exit": result.exit, "output": result.text()}));
        Ok(result)
    }

    fn readback(&mut self, name: &str, observed: Value) {
        self.readbacks
            .push(json!({"name": name, "observed": observed}));
    }

    fn exercise(&mut self) -> Result<Vec<Value>> {
        self.bun = bun()?;
        let version = capture(Command::new(&self.bun).arg("--version"), DEVELOPER)?;
        ensure!(version.exit == 0, "bun --version: {}", version.text());
        self.readback(
            "bun",
            json!({"path": self.bun, "version": version.stdout.trim()}),
        );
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
    };
    let verdict = suite.exercise();
    let removed = holder.close().context("removing the workflow sandbox");
    let verdict = verdict.and_then(|events| removed.map(|()| events));
    let checks = suite.records.len();
    let mut report = json!({
        "runner": "mcu-dev e2e workflow-maintenance",
        "bunEntryPoints": BUN_ENTRY_POINTS,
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
