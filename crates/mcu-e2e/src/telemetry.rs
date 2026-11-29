//! The offline section of the rust-telemetry suite: the telemetry probe through every writer and
//! reader mode on disposable logs. It starts no product process and needs no permission.
//!
//! The suite's last step, one trace through the real product chain, is not here. It needs a
//! private engine, so `rust-telemetry` itself stays on its original runner.
//!
//! Failure modes, listed before this runner: a dropped, weakened or reordered assertion; changed
//! fixture bytes or probe environment; a skipped redaction check; a refusal accepted without
//! reading the untouched file back; an unbounded child; stderr that is quietly drained;
//! processes left behind; a pass reported from the host.
mod backpressure;
mod diagnostics;
mod holder;
mod ownership;
mod process;
mod trace;
mod writer;

use crate::{ax_app::checked, guest};
use anyhow::{Context, Result, bail, ensure};
use holder::Holder;
use process::{reject, succeed};
use serde_json::{Value, json};
use std::{
    fs,
    io::Write,
    os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt, PermissionsExt},
    path::{Path, PathBuf},
    process::Command,
    time::Duration,
};
use trace::Receipt;

/// Made up for this suite. It stands in for private text that must never reach a log.
const SENTINEL: &str = "private payload: password=https://example.invalid/token";
const SCAN_BUDGET: usize = 4 * 1024 * 1024;
const SHORT: Duration = Duration::from_secs(5);
/// Also bounds the three children the original awaited without a limit.
const LONG: Duration = Duration::from_secs(20);

struct Probe {
    root: PathBuf,
    binary: PathBuf,
    /// The private directory that holds every disposable log.
    directory: PathBuf,
    base: Vec<(String, String)>,
}
impl Probe {
    /// The probe aimed at one trace file, with the suite's labels.
    fn command(&self, file: &Path) -> Command {
        let mut command = Command::new(&self.binary);
        command
            .envs(self.base.iter().map(|(key, value)| (key, value)))
            .env("MACOS_COMPUTER_USE_TRACE_FILE", file);
        command
    }

    /// One mode run to a clean finish: nothing on stderr and a receipt on stdout.
    fn finish(&self, mode: &str, file: &Path) -> Result<Receipt> {
        let done = succeed(
            self.command(file).arg(mode).current_dir(&self.root),
            Some(LONG),
        )?;
        ensure!(
            done.stderr.is_empty(),
            "{mode} wrote to stderr: {}",
            done.stderr
        );
        serde_json::from_str(&done.stdout).with_context(|| format!("{mode} receipt"))
    }

    /// `normal` must be refused for this file within the bound.
    fn refuses(&self, file: &Path, what: &str) -> Result<()> {
        reject(self.command(file).arg("normal"), SHORT, what).map(|_| ())
    }

    /// A path inside the private directory by its name there.
    fn private_name(&self, path: &Path) -> String {
        path.strip_prefix(&self.directory)
            .map(|rest| rest.to_string_lossy().into_owned())
            .unwrap_or_default()
    }

    fn hold(&self, file: &Path, mode: &str) -> Result<Holder> {
        let mut command = self.command(file);
        command.arg(mode);
        Holder::start(command, holder::blocked_stderr(file, mode)?)
    }
}

/// Write a fixture file that only this user can read, as the original created them.
fn private_file(path: &Path, bytes: &[u8]) -> Result<()> {
    fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .mode(0o600)
        .open(path)?
        .write_all(bytes)?;
    Ok(())
}

fn flushed(receipt: &Receipt, what: &str) -> Result<()> {
    ensure!(receipt.flushed == Some(true), "{what} did not flush");
    Ok(())
}

fn sha256(path: &Path) -> Result<String> {
    let listing = checked(
        Command::new("/usr/bin/shasum")
            .args(["-a", "256"])
            .arg(path),
    )?;
    listing
        .split_whitespace()
        .next()
        .filter(|digest| digest.len() == 64)
        .map(str::to_owned)
        .with_context(|| format!("no digest for {}", path.display()))
}

fn name(path: &Path) -> String {
    path.file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_default()
}

fn checks(root: &Path, artifact: &Path) -> Result<Value> {
    let directory = artifact.join("private");
    let probe = Probe {
        root: root.to_owned(),
        binary: root.join("build/rust-telemetry-probe"),
        directory: directory.clone(),
        base: [
            ("MACOS_COMPUTER_USE_LOG_STDERR", "0"),
            ("MACOS_COMPUTER_USE_RUN_ID", "rust-telemetry-e2e"),
            ("MACOS_COMPUTER_USE_SUITE", "rust-telemetry"),
            ("MACOS_COMPUTER_USE_TASK_ID", "failure-contract"),
            ("MACOS_COMPUTER_USE_EPISODE_ID", "single"),
            ("MCU_E2E_PRIVATE_PANIC", SENTINEL),
        ]
        .map(|(key, value)| (key.to_owned(), value.to_owned()))
        .to_vec(),
    };
    // The original order: writer modes, ownership and refusals, then diagnostics.
    let written = writer::check(&probe)?;
    let owned = ownership::check(&probe, &written.normal_file)?;
    let diagnostic_paths = diagnostics::check(
        &probe,
        artifact,
        written.normal_file.clone(),
        written.panic_file.clone(),
        owned.broad_file.clone(),
        owned.fifo_file.clone(),
    )?;
    let mut hashes = serde_json::Map::new();
    hashes.insert(name(&probe.binary), json!(sha256(&probe.binary)?));
    let mut private_files: Vec<String> = fs::read_dir(&directory)?
        .map(|entry| Ok(entry?.file_name().to_string_lossy().into_owned()))
        .collect::<Result<_>>()?;
    private_files.sort_unstable();
    Ok(json!({
        "outcome": "passed",
        "schemaVersion": 2,
        "hashes": hashes,
        "burst": written.burst,
        "shutdownRaces": written.shutdown_races,
        "crashRecovery": written.crash_recovery,
        "terminalBackpressure": written.terminal_backpressure,
        "pendingShutdown": owned.pending_shutdown,
        "drainingOwnerFile": owned.draining_owner_file,
        "emitP95Micros": written.emit_p95_micros,
        "diagnosticPathIndexes": diagnostic_paths,
        "privateFiles": private_files,
    }))
}

pub fn run(root: &Path) -> Result<()> {
    guest::require_vm("rust-telemetry-offline")?;
    let artifact = guest::artifact_dir(root, "rust-telemetry-offline")?;
    let directory = artifact.join("private");
    fs::DirBuilder::new().mode(0o700).create(&directory)?;
    fs::set_permissions(&directory, fs::Permissions::from_mode(0o700))?;
    report(root, &artifact, None)
}

/// What `run_in` leaves for the suite's entry. Never `result.json`: in the entry's directory that
/// name is the whole suite's result, and the entry writes it only after its product chain passed.
const SECTION_RESULT: &str = "offline-result.json";

/// The same section for the suite's original entry, inside the artifact directory that entry
/// made. The entry keeps its own report and its product chain; this fills `private` with the
/// logs and writes `diagnostics.json` and, under `SECTION_RESULT`, its figures for the entry.
pub fn run_in(root: &Path, artifact: &Path) -> Result<()> {
    guest::require_vm("rust-telemetry-offline")?;
    let parent = root
        .join("artifacts")
        .canonicalize()
        .context("the checkout has no artifacts directory")?;
    let artifact = artifact
        .canonicalize()
        .with_context(|| format!("artifact directory {}", artifact.display()))?;
    ensure!(
        artifact.parent() == Some(parent.as_path()),
        "{} is not directly below {}",
        artifact.display(),
        parent.display()
    );
    let directory = artifact.join("private");
    let found = fs::symlink_metadata(&directory)
        .with_context(|| format!("{} is missing", directory.display()))?;
    ensure!(
        found.is_dir()
            && found.mode() & 0o7777 == 0o700
            && found.uid() == unsafe { libc::geteuid() },
        "{} is not an owner-only directory of this user",
        directory.display()
    );
    ensure!(
        fs::read_dir(&directory)?.next().is_none(),
        "{} already holds files",
        directory.display()
    );
    for taken in ["result.json", SECTION_RESULT] {
        ensure!(
            fs::symlink_metadata(artifact.join(taken)).is_err(),
            "{} already holds {taken}",
            artifact.display()
        );
    }
    report(root, &artifact, Some(SECTION_RESULT))
}

/// `section` is the file a caller's directory gets; without one this is the standalone command
/// and the result is its own `result.json`.
fn report(root: &Path, artifact: &Path, section: Option<&str>) -> Result<()> {
    let publish = |mut result: Value| -> Result<()> {
        let Some(name) = section else {
            return guest::publish(artifact, &result).map(|_| ());
        };
        // Marked as one section, so it cannot be read as the suite's outcome.
        result["section"] = json!("offline");
        let mut file = tempfile::NamedTempFile::new_in(artifact)?;
        serde_json::to_writer_pretty(file.as_file_mut(), &result)?;
        file.write_all(b"\n")?;
        file.persist(artifact.join(name))?;
        Ok(())
    };
    match checks(root, artifact) {
        Ok(result) => {
            publish(result)?;
            println!("rust telemetry offline passed: {}", artifact.display());
            Ok(())
        }
        Err(error) => {
            publish(
                json!({"outcome": "failed", "schemaVersion": 2, "error": format!("{error:#}")}),
            )?;
            bail!(
                "rust telemetry offline failed: {error:#}; see {}",
                artifact.display()
            )
        }
    }
}
