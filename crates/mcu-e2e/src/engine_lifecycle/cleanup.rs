//! Guest-side cleanup of exact native fixture executables, with every sweep recorded.
use super::support::{bounded, checked, frontmost_app, now_iso, sign_for_tests, swiftc};
use anyhow::{Context, Result, ensure};
use regex::Regex;
use serde_json::{Map, Value, json};
use std::{
    env, fs,
    io::Write,
    os::unix::fs::{MetadataExt, OpenOptionsExt},
    path::{Path, PathBuf},
    process::Command,
    thread,
    time::{Duration, Instant},
};

const FIXTURE_BINARY: &str =
    "/Rust System Lifecycle Fixture.app/Contents/MacOS/rust-system-lifecycle-fixture";

/// The helper's complete recognized set. A changed helper must fail this runner.
fn recognized_shapes() -> Value {
    let lifecycle = |prefix: &str| json!({"runPrefix": prefix, "binarySuffix": FIXTURE_BINARY});
    json!([
        lifecycle("rust-system-lifecycle-"),
        lifecycle("rust-native-compatibility-"),
        lifecycle("cli-enrollment-"),
        lifecycle("rust-publication-authority-"),
        {"runPrefix": "rust-menus-", "binarySuffix": "/AX Actions Fixture.app/Contents/MacOS/ax-actions-fixture"},
        lifecycle("rust-capture-artifacts-"),
        lifecycle("rust-capture-artifacts-followthrough-"),
        lifecycle("rust-cli-capture-artifacts-"),
    ])
}

fn write_private(path: &Path, value: &Value) -> Result<()> {
    let mut file = fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .mode(0o600)
        .open(path)?;
    file.write_all(serde_json::to_string_pretty(value)?.as_bytes())?;
    Ok(())
}

fn rows(report: &Value, key: &str) -> Vec<Value> {
    report[key].as_array().cloned().unwrap_or_default()
}

fn empty(report: &Value, key: &str) -> bool {
    report[key].as_array().is_some_and(Vec::is_empty)
}

pub(super) struct FixtureCleanup {
    root: PathBuf,
    artifact: PathBuf,
    private: PathBuf,
    helper: PathBuf,
    records: Vec<Value>,
}

impl FixtureCleanup {
    /// Build and sign the helper, record the runner's ordering proof, then recover earlier runs.
    pub fn start(root: &Path, artifact: &Path) -> Result<Self> {
        let private = artifact.join("private");
        let mut session = Self {
            root: root.to_owned(),
            artifact: artifact.to_owned(),
            helper: private.join("fixture-cleanup"),
            private,
            records: Vec::new(),
        };
        let built = swiftc(
            root,
            &[
                "-swift-version",
                "5",
                "e2e/RustSystemLifecycleCleanup.swift",
            ],
            &session.helper,
            Some(Duration::from_secs(30)),
        )
        .and_then(|()| sign_for_tests(&session.helper));
        if let Err(error) = built {
            session.record(json!({"phase": "compile-cleanup", "error": format!("{error:#}")}))?;
            return Err(error);
        }
        match env::var("MACOS_COMPUTER_USE_LIFECYCLE_PREFRESH_REPORT")
            .ok()
            .filter(|path| !path.is_empty())
        {
            Some(path) => {
                ensure!(
                    Regex::new(
                        r"^/Volumes/My Shared Files/out/[0-9T-]+Z/lifecycle-pre-fresh\.json$"
                    )?
                    .is_match(&path),
                    "unexpected pre-fresh report path {path}"
                );
                let report: Value = serde_json::from_slice(&fs::read(&path)?)?;
                let checkout = root.to_str().context("checkout path is not UTF-8")?;
                ensure!(
                    report["ok"] == true
                        && report["phase"] == "before-artifact-deletion"
                        && report["root"] == checkout,
                    "runner pre-fresh report does not cover this checkout before artifact deletion"
                );
                write_private(&session.private.join("runner-pre-fresh.json"), &report)?;
                session.record(json!({
                    "phase": "official-runner-ordering",
                    "report": "runner-pre-fresh.json",
                    "recoveredBeforeArtifactDeletion": true,
                }))?;
            }
            None => session.record(json!({
                "phase": "official-runner-ordering",
                "evidence": "unproven: direct suite invocation has no pre-fresh report",
            }))?,
        }
        session.run("recover-earlier-runs", Some("all"))?;
        Ok(session)
    }

    fn save(&self) -> Result<()> {
        let path = self.private.join("fixture-cleanup.json");
        let temporary = self.private.join("fixture-cleanup.json.tmp");
        write_private(&temporary, &json!({"records": self.records}))?;
        fs::rename(temporary, path)?;
        Ok(())
    }

    pub fn record(&mut self, value: Value) -> Result<()> {
        self.records.push(value);
        self.save()
    }

    /// One sweep of `scope` (this run's artifact directory unless given). The helper's report
    /// must say `ok`; whatever it printed is recorded before the verdict is returned.
    pub fn run(&mut self, phase: &str, scope: Option<&str>) -> Result<Value> {
        let scope = match scope {
            Some(scope) => scope.to_owned(),
            None => self
                .artifact
                .to_str()
                .context("artifact path is not UTF-8")?
                .to_owned(),
        };
        let mut stdout = String::new();
        let mut report = None;
        let outcome = (|| -> Result<Value> {
            let done = bounded(
                Command::new(&self.helper).arg(&self.root).arg(&scope),
                Duration::from_secs(45),
                1 << 20,
            )?;
            stdout = done.stdout;
            report = serde_json::from_str::<Value>(&stdout).ok();
            ensure!(
                done.status.success(),
                "fixture cleanup {phase}: {}: {}",
                done.status,
                done.stderr.trim()
            );
            let parsed = report
                .clone()
                .with_context(|| format!("fixture cleanup {phase} printed no report"))?;
            ensure!(parsed["ok"] == true, "fixture cleanup {phase}: {stdout}");
            Ok(parsed)
        })();
        let mut row = Map::new();
        row.insert("phase".into(), json!(phase));
        row.insert("scope".into(), json!(scope));
        row.insert("observedAt".into(), json!(now_iso()));
        match &report {
            Some(report) => row.insert("report".into(), report.clone()),
            None => row.insert("raw".into(), json!(stdout)),
        };
        row.insert(
            "error".into(),
            outcome
                .as_ref()
                .err()
                .map_or(Value::Null, |error| json!(format!("{error:#}"))),
        );
        let saved = self.record(Value::Object(row));
        let report = outcome?;
        saved?;
        Ok(report)
    }

    /// Launch the real fixture without keeping a handle, as a lost caller would, and prove the
    /// helper finds and ends exactly that process, twice over, without taking the foreground.
    pub fn probe(&mut self, bundle: &Path, fixture_state: &Path) -> Result<()> {
        // A failed launch can leave an instance without a PID receipt. First prove this exact
        // scope is recognized and empty, so setup-failure cleanup owns it.
        let preflight = self.run("orphan-probe-preflight", None)?;
        ensure!(
            empty(&preflight, "candidates") && empty(&preflight, "actions"),
            "fixture scope was not empty before the probe"
        );
        let executable = bundle.join("Contents/MacOS/rust-system-lifecycle-fixture");
        let run_name = self
            .artifact
            .file_name()
            .and_then(|name| name.to_str())
            .context("artifact directory has no name")?;
        let artifact = self
            .artifact
            .to_str()
            .context("artifact path is not UTF-8")?;
        ensure!(
            rows(&preflight, "recognizedShapes").iter().any(|shape| {
                shape["runPrefix"]
                    .as_str()
                    .is_some_and(|prefix| run_name.starts_with(prefix))
                    && shape["binarySuffix"].as_str().is_some_and(|suffix| {
                        executable.to_str() == Some(format!("{artifact}{suffix}").as_str())
                    })
            }),
            "probe executable matches the exact recognized run shape"
        );
        let metadata = fs::symlink_metadata(&executable)?;
        ensure!(
            metadata.is_file() && metadata.uid() == unsafe { libc::getuid() },
            "probe executable is not an owned regular file"
        );
        ensure!(
            fs::canonicalize(&executable)? == executable,
            "probe executable is reached through a link"
        );
        let before = frontmost_app()?;
        // Simulate a lost caller: launch the real fixture without retaining a child or PID handle.
        checked(
            Command::new("/usr/bin/open").args(["-g", "-n"]).arg(bundle),
            Duration::from_secs(10),
        )?;
        let deadline = Instant::now() + Duration::from_secs(8);
        let mut pid = None;
        while Instant::now() < deadline {
            pid = fs::read(fixture_state)
                .ok()
                .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
                .and_then(|state| state["pid"].as_i64())
                .filter(|pid| *pid != 0);
            if pid.is_some() {
                break;
            }
            thread::sleep(Duration::from_millis(10));
        }
        let pid = pid.context("native fixture published the orphan-style probe receipt")?;
        let first = self.run("orphan-probe-reap", None)?;
        ensure!(
            first["recognizedShapes"] == recognized_shapes(),
            "cleanup helper recognizes a different set of fixture shapes"
        );
        ensure!(
            rows(&first, "candidates")
                .iter()
                .any(|candidate| candidate["pid"].as_i64() == Some(pid)),
            "exact kernel path discovers the unassigned fixture"
        );
        ensure!(
            rows(&first, "actions").iter().any(|action| {
                action["pid"].as_i64() == Some(pid)
                    && action["action"] == "original-instance-exited"
            }),
            "the original fixture instance was not observed to exit"
        );
        let second = self.run("orphan-probe-idempotent", None)?;
        ensure!(
            empty(&second, "candidates"),
            "second sweep still found a fixture"
        );
        let after = frontmost_app()?;
        ensure!(
            after["pid"] == before["pid"],
            "background recovery probe preserved foreground"
        );
        fs::rename(
            fixture_state,
            self.private.join("fixture-repeatability-state.json"),
        )?;
        self.record(json!({
            "phase": "repeatability-probe",
            "pid": pid,
            "before": before,
            "after": after,
            "exactProcessReaped": true,
            "secondSweepEmpty": true,
        }))
    }
}
