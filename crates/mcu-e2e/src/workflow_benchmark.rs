//! Guest regression for the benchmark workflow (registered `workflow-benchmark`, parked): the public
//! plan and its refusals, the task list with the image exclusion, and the sequential batch
//! orchestrator against a disposable runner. No model, VM operation or spend.
//!
//! The subject is still JavaScript and runs under Bun, as it did for the old suite: the public plan
//! entry `scripts/vm.ts`, `eval/runner.ts tasks`, and `runBenchmarkBatch` in
//! `scripts/workflow-benchmark.ts`, whose step command starts `bun <root>/eval/runner.ts`. Every
//! expectation below is calculated here, independently of that code.
mod scripts;

use crate::guest;
use anyhow::{Context, Result, ensure};
use scripts::{BATCH, RUNNER};
use serde_json::{Value, json};
use std::{
    env, fs,
    io::{Read, Seek},
    os::unix::process::{CommandExt, ExitStatusExt},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    thread,
    time::{Duration, Instant},
};

const SELECTION: [&str; 7] = [
    "--suite",
    "macarena",
    "--suite",
    "osworld-port",
    "--max-usd",
    "5",
    "--approved",
];
const XCODE: &str = "3c1ab04a-79ef-4cc0-8dd3-5dd09d70f233";
const RUNNABLE: &str = "fixture-runnable-task";
const CAP: &str = "Benchmark requires --max-usd <positive dollars> and --approved before boot";
struct Run {
    exit: i32,
    stdout: String,
    output: String,
}
struct Suite {
    project: PathBuf,
    root: PathBuf,
    bun: PathBuf,
    evidence: Vec<Value>,
}

fn text(mut file: fs::File) -> Result<String> {
    file.rewind()?;
    let mut bytes = Vec::new();
    file.read_to_end(&mut bytes)?;
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}
fn read(path: &Path) -> Result<Value> {
    serde_json::from_slice(&fs::read(path)?).with_context(|| format!("read {}", path.display()))
}

impl Suite {
    /// Run a command from the disposable root, bounded at the old suite's 30 seconds.
    fn command(&self, program: &Path, args: &[&str], environment: &[(&str, &str)]) -> Result<Run> {
        let (out, err) = (tempfile::tempfile()?, tempfile::tempfile()?);
        let mut child = Command::new(program)
            .args(args)
            .envs(environment.iter().copied())
            .current_dir(&self.root)
            .stdin(Stdio::null())
            .stdout(out.try_clone()?)
            .stderr(err.try_clone()?)
            .process_group(0)
            .spawn()
            .with_context(|| format!("start {}", program.display()))?;
        let deadline = Instant::now() + Duration::from_secs(30);
        let status = loop {
            if let Some(status) = child.try_wait()? {
                break status;
            }
            if Instant::now() >= deadline {
                unsafe { libc::kill(-(child.id() as i32), libc::SIGKILL) };
            }
            thread::sleep(Duration::from_millis(20));
        };
        let stdout = text(out)?;
        Ok(Run {
            exit: status
                .code()
                .unwrap_or_else(|| 128 + status.signal().unwrap_or(0)),
            output: format!("{stdout}{}", text(err)?),
            stdout,
        })
    }
    fn bun(&self, script: &str, args: &[&str]) -> Result<Run> {
        let script = self.project.join(script);
        let mut words = vec![script.to_str().context("non-UTF-8 project path")?];
        words.extend(args);
        self.command(&self.bun.clone(), &words, &[])
    }

    /// The public plan, exactly, and each refusal with its own sentence.
    fn plans(&mut self) -> Result<()> {
        let plan_args = |extra: &[&'static str]| {
            let mut args = vec!["bench", "27"];
            args.extend(extra);
            args.push("--plan");
            args
        };
        let planned = self.bun("scripts/vm.ts", &plan_args(&SELECTION))?;
        ensure!(
            planned.exit == 0,
            "the public plan failed: {}",
            planned.output
        );
        let plan: Value = serde_json::from_str(&planned.stdout).context("the plan is not JSON")?;
        let want = json!({"vm": "mcu-macos-27", "families": ["macarena", "osworld-port"],
                          "maxUsd": 5, "args": [], "runtime": "rust"});
        ensure!(plan == want, "the public plan is {plan}, expected {want}");
        self.evidence.push(
            json!({"scenario": "public-plan", "exit": planned.exit, "output": planned.output}),
        );
        let resume = [&SELECTION[..], &["--resume", "/tmp/old-run"]].concat();
        let second_cap = [&SELECTION[..], &["--max-usd", "10"]].concat();
        let refusals: [(Vec<&'static str>, &str); 5] = [
            (
                vec!["--suite", "unknown", "--max-usd", "5", "--approved"],
                "Unknown benchmark family unknown",
            ),
            (
                vec!["--suite", "macarena", "--max-usd", "NaN", "--approved"],
                CAP,
            ),
            (vec!["--suite", "macarena", "--max-usd", "5"], CAP),
            (
                resume,
                "Resume one benchmark family at a time; batch receipts are independent",
            ),
            (second_cap, "Specify one aggregate --max-usd cap"),
        ];
        for (args, sentence) in refusals {
            let rejected = self.bun("scripts/vm.ts", &plan_args(&args))?;
            ensure!(
                rejected.exit != 0
                    && rejected.stdout.is_empty()
                    && rejected.output.contains(sentence),
                "bench {args:?} --plan did not refuse with {sentence:?}: exit {} {}",
                rejected.exit,
                rejected.output
            );
            self.evidence.push(json!({"scenario": "invalid-plan", "args": args, "exit": rejected.exit, "output": rejected.output}));
        }
        Ok(())
    }

    /// The task list on a local catalogue: the image exclusion as written in eval/excluded-tasks.json,
    /// its refusal, its reversal and a drifted list. Nothing runs and no model is called.
    fn tasks(&mut self) -> Result<()> {
        let catalog = self.root.join("catalog");
        let folder = catalog.join("evaluation_examples/macarena/advanced_apps");
        fs::create_dir_all(&folder)?;
        for id in [XCODE, RUNNABLE] {
            let task = json!({"id": id, "instruction": format!("Fixture task {id}"), "evaluator": [["echo True", 100]]});
            fs::write(
                folder.join(format!("{id}.json")),
                serde_json::to_vec(&task)?,
            )?;
        }
        let base = catalog.to_str().context("non-UTF-8 root")?.to_owned();
        let tasks = |suite: &Suite, extra: &[&str]| {
            let mut args = vec!["tasks", "--suite", "macarena", "--base", &base];
            args.extend(extra);
            suite.bun("eval/runner.ts", &args)
        };
        let entry = read(&self.project.join("eval/excluded-tasks.json"))?["tasks"][XCODE].clone();
        let reason = entry["reason"]
            .as_str()
            .context("the Xcode exclusion has no reason")?
            .to_owned();
        let decision = entry["decision"].as_str().unwrap_or_default();
        let date = decision.strip_prefix("Confirmed on ").unwrap_or_default();
        ensure!(
            reason.contains("Xcode")
                && date
                    .get(..10)
                    .is_some_and(|day| day.bytes().enumerate().all(|(i, b)| {
                        if i == 4 || i == 7 {
                            b == b'-'
                        } else {
                            b.is_ascii_digit()
                        }
                    }))
                && date
                    .get(10..)
                    .is_some_and(|rest| rest.starts_with(": keep this exclusion")),
            "eval/excluded-tasks.json no longer carries the confirmed Xcode exclusion: {entry}"
        );

        let listed = tasks(self, &[])?;
        ensure!(listed.exit == 0, "the task list failed: {}", listed.output);
        let report: Value =
            serde_json::from_str(&listed.stdout).context("the task list is not JSON")?;
        let excluded = json!([{"id": XCODE, "family": "macarena", "source": "image-exclusion", "reason": reason,
                                "decision": entry["decision"], "restore": entry["restore"]}]);
        ensure!(
            report
                == json!({"suite": "macarena", "catalogued": 2, "runnable": 1, "selected": [RUNNABLE], "excluded": excluded}),
            "the task list is {report}"
        );
        let named = tasks(self, &["--tasks", XCODE])?;
        let refusal = format!("Task {XCODE} is excluded: {reason}");
        ensure!(
            named.exit != 0 && named.stdout.is_empty() && named.output.contains(&refusal),
            "naming the excluded task did not refuse with {refusal:?}: {}",
            named.output
        );
        let empty = self.root.join("no-exclusions.json");
        fs::write(&empty, r#"{"tasks":{}}"#)?;
        let reversed = tasks(
            self,
            &["--exclusions", empty.to_str().context("non-UTF-8 root")?],
        )?;
        let value: Value = serde_json::from_str(&reversed.stdout).unwrap_or_default();
        ensure!(
            reversed.exit == 0
                && value["excluded"] == json!([])
                && value["selected"] == json!([XCODE, RUNNABLE]),
            "the reversal did not select both tasks: {}",
            reversed.output
        );
        let stale = self.root.join("stale-exclusions.json");
        fs::write(
            &stale,
            r#"{"tasks":{"renamed-upstream":{"family":"macarena","reason":"x","restore":"x"}}}"#,
        )?;
        let drifted = tasks(
            self,
            &["--exclusions", stale.to_str().context("non-UTF-8 root")?],
        )?;
        let sentence = "Exclusion renamed-upstream matches no macarena task; the catalog changed, so fix eval/excluded-tasks.json before spending";
        ensure!(
            drifted.exit != 0 && drifted.stdout.is_empty() && drifted.output.contains(sentence),
            "a drifted exclusion list did not stop the run: {}",
            drifted.output
        );
        self.evidence
            .push(json!({"scenario": "task-exclusion", "excluded": report["excluded"]}));
        Ok(())
    }

    /// One batch per runner policy, each checked against an independently calculated outcome.
    fn batches(&mut self) -> Result<()> {
        fs::create_dir_all(self.root.join("eval"))?;
        fs::write(self.root.join("eval/runner.ts"), RUNNER)?;
        let invalid = "Error: Invalid spend/result receipt for macarena; no next family started";
        for (mode, cost) in [
            ("normal", 1.25),
            ("exhausted", 5.0),
            ("missing", 1.0),
            ("invalid", 1.0),
            ("unresolved", 1.0),
            ("legacy", 1.0),
            ("infrastructure", 1.0),
            ("stopped", 1.0),
        ] {
            fs::write(
                self.root.join("policy.json"),
                json!({"mode": mode, "cost": cost}).to_string(),
            )?;
            fs::write(self.root.join("calls.jsonl"), "")?;
            let directory = self.root.join(mode);
            let output = self.root.join(format!("artifacts/benchmark-batch-{mode}"));
            let run = |family: &str| output.join(family).to_string_lossy().into_owned();
            let path = |p: &Path| p.to_str().map(str::to_owned).context("non-UTF-8 root");
            let batch = self.command(
                &self.bun.clone(),
                &["-e", BATCH],
                &[
                    ("W03_PROJECT", &path(&self.project)?),
                    ("W03_ROOT", &path(&self.root)?),
                    ("W03_DIRECTORY", &path(&directory)?),
                    ("W03_SELECTION", &serde_json::to_string(&SELECTION)?),
                ],
            )?;
            ensure!(
                batch.exit == 0,
                "{mode}: the orchestrator could not be started: {}",
                batch.output
            );
            let error = serde_json::from_str::<Value>(&batch.stdout)
                .context("no orchestrator outcome")?["error"]
                .clone();
            let report = read(&directory.join("benchmark-batch.json"))?;
            let calls: Vec<Value> = fs::read_to_string(self.root.join("calls.jsonl"))?
                .lines()
                .map(serde_json::from_str)
                .collect::<Result<_, _>>()?;
            let argv = |family: &str, cap: &str| {
                json!([
                    "run",
                    "--lab",
                    "osworld",
                    "--suite",
                    family,
                    "--approved",
                    "--max-usd",
                    cap,
                    "--out",
                    run(family)
                ])
            };
            let first = json!({"family": "macarena", "maxUsd": 5, "args": argv("macarena", "5")});
            let one = |spent: Value, stopped: Option<&str>| {
                let mut entry =
                    json!({"family": "macarena", "directory": run("macarena"), "spentUsd": spent});
                if let Some(text) = stopped {
                    entry["stopped"] = json!(text);
                }
                entry
            };
            // spentUsd, knownSpentUsd, spendComplete, runs, stopped, failure, complete
            let (spent, known, settled, runs, stopped, failure, complete, want_calls) = match mode {
                "normal" => (
                    json!(2.5),
                    json!(2.5),
                    true,
                    json!([one(json!(1.25), None),
                    {"family": "osworld-port", "directory": run("osworld-port"), "spentUsd": 1.25}]),
                    None,
                    None,
                    true,
                    json!([first, {"family": "osworld-port", "maxUsd": 3.75, "args": argv("osworld-port", "3.75")}]),
                ),
                "exhausted" => (
                    json!(5),
                    json!(5),
                    true,
                    json!([one(json!(5), None)]),
                    Some("Aggregate benchmark cost cap reached"),
                    None,
                    false,
                    json!([first]),
                ),
                "stopped" => (
                    json!(1),
                    json!(1),
                    true,
                    json!([one(json!(1), Some("run cost cap"))]),
                    Some("macarena: run cost cap"),
                    None,
                    false,
                    json!([first]),
                ),
                "infrastructure" => (
                    json!(1),
                    json!(1),
                    true,
                    json!([one(json!(1), None)]),
                    None,
                    Some(
                        "Error: macarena had infrastructure failures; inspect its evidence before continuing",
                    ),
                    false,
                    json!([first]),
                ),
                "missing" => (
                    Value::Null,
                    json!(0),
                    false,
                    json!([]),
                    None,
                    error.as_str().filter(|e| e.contains("run-result.json")),
                    false,
                    json!([first]),
                ),
                _ => (
                    Value::Null,
                    json!(0),
                    false,
                    json!([]),
                    None,
                    Some(invalid),
                    false,
                    json!([first]),
                ),
            };
            let mut want = json!({"version": 2, "runtime": "rust", "families": ["macarena", "osworld-port"], "maxUsd": 5,
                                  "spentUsd": spent, "knownSpentUsd": known, "spendComplete": settled, "runs": runs, "complete": complete});
            if let Some(text) = stopped {
                want["stopped"] = json!(text);
            }
            if let Some(text) = failure {
                want["failure"] = json!(text);
            }
            ensure!(
                failure.is_some() || mode != "missing",
                "missing: the error names no missing receipt: {error}"
            );
            ensure!(
                error == json!(failure),
                "{mode}: the orchestrator threw {error}, expected {failure:?}"
            );
            ensure!(
                report == want,
                "{mode}: benchmark-batch.json is {report}, expected {want}"
            );
            ensure!(
                json!(calls) == want_calls,
                "{mode}: the runner was started as {calls:?}, expected {want_calls}"
            );
            self.evidence
                .push(json!({"mode": mode, "report": report, "calls": calls, "error": error}));
        }
        Ok(())
    }
}

pub fn run(project: &Path) -> Result<()> {
    guest::require_vm("workflow-benchmark")?;
    let artifact = project.join("artifacts/workflow-benchmark");
    fs::create_dir_all(&artifact)?;
    let root = tempfile::Builder::new()
        .prefix("mcu-benchmark-batch-")
        .tempdir()?;
    let bun = env::split_paths(&env::var_os("PATH").unwrap_or_default())
        .map(|directory| directory.join("bun"))
        .find(|candidate| candidate.is_file());
    let mut suite = Suite {
        project: project.to_owned(),
        root: root.path().canonicalize()?,
        bun: bun.clone().unwrap_or_default(),
        evidence: Vec::new(),
    };
    let result = bun
        .context("bun is not on PATH; the plan entry, the task list and the orchestrator still run under it")
        .and_then(|_| suite.plans())
        .and_then(|()| suite.tasks())
        .and_then(|()| suite.batches());
    let mut report = json!({
        "ok": result.is_ok(),
        "outcome": if result.is_ok() { "passed" } else { "failed" },
        "scenarios": suite.evidence.len(),
        "subjectUnderBun": ["scripts/vm.ts bench --plan", "eval/runner.ts tasks", "runBenchmarkBatch in scripts/workflow-benchmark.ts", "the disposable eval/runner.ts"],
        "evidence": suite.evidence,
    });
    if let Err(error) = &result {
        report["failure"] = json!(format!("{error:#}"));
    }
    guest::publish(&artifact, &report)?;
    println!(
        "{}",
        json!({"outcome": report["outcome"], "scenarios": report["scenarios"], "artifact": artifact})
    );
    result.and(
        root.close()
            .context("removing the disposable benchmark root"),
    )
}
