//! `scripts/mcu-dev vm rescue-artifacts` against a stub Tart whose `exec` runs the
//! guest half locally. Each scenario owns its host and guest homes, so no evidence is
//! shared. The seven frozen scenarios give the guest the staged driver, which exports
//! and acknowledges by itself. A control after them gives it only what an older session
//! left, the Bun forwarder, and is the one place this suite uses Bun.
use super::{
    DEVELOPER, Output, Suite, capture, matches,
    tart_stub::{self, VM, calls, managed},
    text,
};
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::{
    env,
    ffi::OsString,
    fs,
    os::unix::fs::{PermissionsExt, symlink},
    path::{Path, PathBuf},
    process::Command,
};

const EVIDENCE: [(&str, &str); 2] = [("a.log", "first\n"), ("nested/b.json", "{\"b\":2}\n")];

/// What the guest has for export and acknowledgement. The driver's rescue asks the
/// guest which one it holds and names its answer in the session report.
#[derive(Clone, Copy)]
enum Exporter {
    /// `dist/mcu-dev`, as a current session stages it.
    Driver,
    /// `scripts/vm-artifacts.ts` beside `vm-tools/bun/bun`, as an older session left it.
    Forwarder,
}

impl Exporter {
    fn name(self) -> &'static str {
        match self {
            Self::Driver => "driver",
            Self::Forwarder => "staged-forwarder",
        }
    }

    // The capability reply names "acknowledge" too. Count the actual exporter invocation.
    fn acknowledges(self, script: &str) -> bool {
        script.contains(&format!("{} acknowledge ", self.command()))
    }

    // The guest command the rescue runs with this tool, up to its verb.
    fn command(self) -> &'static str {
        match self {
            Self::Driver => "./dist/mcu-dev artifacts",
            Self::Forwarder => "scripts/vm-artifacts.ts",
        }
    }
}

struct Lab {
    exporter: Exporter,
    host: PathBuf,
    out: PathBuf,
    artifacts: PathBuf,
    marker: PathBuf,
    state: PathBuf,
    log: PathBuf,
    environment: Vec<(&'static str, OsString)>,
}

impl Lab {
    fn new(
        suite: &Suite,
        bin: &Path,
        number: usize,
        pending: bool,
        exporter: Exporter,
    ) -> Result<Self> {
        let base = suite.sandbox.join(format!("rescue-{number}"));
        let host = base.join("host");
        let guest = base.join("guest");
        let repository = guest.join("macos-computer-use");
        let artifacts = repository.join("artifacts");
        let out = host.join("Library/Caches/mcu-vm").join(VM).join("out");
        fs::create_dir_all(&artifacts)?;
        fs::create_dir_all(&out)?;
        symlink(suite.project.join("scripts"), repository.join("scripts"))?;
        match exporter {
            Exporter::Driver => {
                fs::create_dir(repository.join("dist"))?;
                symlink(&suite.driver, repository.join("dist/mcu-dev"))?;
            }
            Exporter::Forwarder => {
                fs::create_dir_all(guest.join("vm-tools/bun"))?;
                symlink(&suite.bun, guest.join("vm-tools/bun/bun"))?;
            }
        }
        for (path, content) in EVIDENCE {
            let file = artifacts.join(path);
            fs::create_dir_all(file.parent().context("evidence has no directory")?)?;
            fs::write(file, content)?;
        }
        let marker = artifacts.join(".vm-export-pending");
        if pending {
            fs::write(&marker, "")?;
        }
        let state = base.join("tart-state");
        let log = base.join("tart-log");
        fs::write(&state, "stopped")?;
        fs::write(&log, "")?;
        let environment = vec![
            ("HOME", host.clone().into_os_string()),
            ("PATH", suite.search_path(bin)?),
            ("STUB_TART_STATE", state.clone().into_os_string()),
            ("STUB_TART_LOG", log.clone().into_os_string()),
            ("STUB_OUT", out.clone().into_os_string()),
            ("STUB_GUEST_HOME", guest.into_os_string()),
        ];
        Ok(Self {
            exporter,
            host,
            out,
            artifacts,
            marker,
            state,
            log,
            environment,
        })
    }

    // The public rescue command, as a developer starts it.
    fn command(suite: &Suite) -> Result<[String; 4]> {
        Ok([
            text(&suite.project.join(super::COORDINATOR))?,
            "vm".to_owned(),
            "rescue-artifacts".to_owned(),
            "27".to_owned(),
        ])
    }

    fn rescue(&self, suite: &mut Suite, extra: &[(&'static str, &str)]) -> Result<Output> {
        let mut environment = self.environment.clone();
        environment.extend(
            extra
                .iter()
                .map(|(key, value)| (*key, OsString::from(*value))),
        );
        suite.supervised(&Self::command(suite)?, &environment)
    }

    // The session report names the tool the guest answered with.
    fn used(&self, report: &Value) -> Result<()> {
        ensure!(
            report["guestTool"] == self.exporter.name(),
            "the rescue used guest tool {}, this guest holds {}",
            report["guestTool"],
            self.exporter.name()
        );
        Ok(())
    }

    fn owned_by(&self, pid: u32, token: &str, label: &str) -> Result<()> {
        let lock = self.host.join("Library/Caches/mcu-vm/workflow.lock");
        fs::create_dir_all(&lock)?;
        let owner = json!({"pid": pid, "token": token, "label": label, "startedAt": ""});
        Ok(fs::write(lock.join("owner.json"), owner.to_string())?)
    }

    // One session per host home. A second report would mean shared evidence.
    fn report(&self) -> Result<Value> {
        let mut reports = Vec::new();
        for entry in fs::read_dir(self.host.join("Library/Caches/mcu-vm/sessions"))? {
            let report = entry?.path().join("result.json");
            if report.is_file() {
                reports.push(report);
            }
        }
        ensure!(
            reports.len() == 1,
            "expected one rescue session report, found {}",
            reports.len()
        );
        Ok(serde_json::from_slice(&fs::read(&reports[0])?)?)
    }

    fn guest_state(&self) -> Result<String> {
        Ok(fs::read_to_string(&self.state)?.trim().to_owned())
    }

    fn untouched(&self, refused: &Output, message: &str) -> Result<()> {
        ensure!(refused.exit != 0, "rescue ran: {}", refused.text());
        ensure!(
            matches(message, &refused.text())?,
            "refusal lacks /{message}/: {}",
            refused.text()
        );
        ensure!(
            managed(&calls(&self.log)?).is_empty(),
            "a refused rescue reached the guest"
        );
        ensure!(self.marker.try_exists()?, "the marker was touched");
        Ok(())
    }
}

fn sha256(path: &Path) -> Result<String> {
    let result = capture(
        Command::new("/usr/bin/openssl")
            .args(["dgst", "-sha256", "-r"])
            .arg(path),
        DEVELOPER,
    )?;
    ensure!(result.exit == 0, "openssl: {}", result.text());
    let digest = result.stdout.split_whitespace().next().unwrap_or_default();
    ensure!(
        digest.len() == 64,
        "unexpected digest output: {}",
        result.stdout
    );
    Ok(digest.to_owned())
}

fn failure(report: &Value) -> &str {
    report["failure"].as_str().unwrap_or_default()
}

// A pending marker with evidence: export, verify, acknowledge, marker gone, VM stopped.
// Returns what was observed, for the caller to record.
fn pending_evidence(lab: &Lab, rescued: &Output) -> Result<Value> {
    ensure!(rescued.exit == 0, "rescue failed: {}", rescued.text());
    let report = lab.report()?;
    lab.used(&report)?;
    ensure!(
        report["outcome"] == "passed"
            && report["markerBefore"] == "pending"
            && report["markerAfter"] == "clear",
        "unexpected rescue report: {report}"
    );
    ensure!(
        !lab.marker.try_exists()?,
        "the marker survived acknowledgement"
    );
    let run = report["export"]
        .as_str()
        .context("report names no export")?;
    ensure!(
        matches("/rescue-[0-9T-]+Z$", run)?,
        "unexpected export {run}"
    );
    let run = Path::new(run);
    ensure!(
        run.join("artifacts-verified.json").is_file(),
        "the export has no verification receipt"
    );
    let manifest: Value = serde_json::from_slice(&fs::read(run.join("artifacts.json"))?)?;
    let entries = manifest["entries"]
        .as_array()
        .context("manifest entries missing")?;
    for (path, content) in EVIDENCE {
        // Rescue deletes no evidence, and the export holds its exact bytes.
        let source = lab.artifacts.join(path);
        ensure!(
            fs::read(&source)? == content.as_bytes(),
            "{path} changed in the guest"
        );
        let digest = sha256(&source)?;
        let recorded = entries
            .iter()
            .find(|entry| entry["path"] == path)
            .with_context(|| format!("{path} is missing from the manifest"))?;
        ensure!(
            recorded["sha256"] == digest.as_str(),
            "{path} was exported as {}, its bytes hash to {digest}",
            recorded["sha256"]
        );
        let object = lab
            .out
            .join("_artifact-objects")
            .join(&digest[..2])
            .join(format!("{digest}.blob"));
        ensure!(
            fs::read(&object)? == content.as_bytes(),
            "the stored object for {path} differs from its evidence"
        );
    }
    let all = calls(&lab.log)?;
    let kinds = managed(&all);
    // `tart run` is spawned detached, so a readiness probe can be logged before it.
    let count = |kind: &str| kinds.iter().filter(|seen| **seen == kind).count();
    ensure!(
        count("run") == 1 && count("stop") == 1 && kinds.last() == Some(&"stop"),
        "expected one boot and one final stop, saw {kinds:?}"
    );
    let scripts: Vec<String> = all.iter().map(|call| call.join(" ")).collect();
    let position = |needle: &str| scripts.iter().position(|script| script.contains(needle));
    let tool = lab.exporter.command();
    let exported = position(&format!("{tool} export"));
    let acknowledged = scripts
        .iter()
        .position(|script| lab.exporter.acknowledges(script));
    ensure!(
        exported.is_some_and(|index| index > 0) && acknowledged > exported,
        "export must precede acknowledgement: {exported:?}, {acknowledged:?}"
    );
    for script in &scripts {
        ensure!(
            !matches("rsync|stageTestWorker|rm -rf", script)?,
            "rescue synced, refreshed or deleted in the guest: {script}"
        );
    }
    ensure!(
        lab.guest_state()? == "stopped",
        "the guest was left running"
    );
    Ok(json!({
        "export": run,
        "tartCalls": kinds,
        "entries": entries.len(),
        "guestTool": lab.exporter.name(),
    }))
}

fn stopped_and_retained(lab: &Lab, failed: &Output) -> Result<Value> {
    ensure!(
        failed.exit == 1,
        "rescue exited {}: {}",
        failed.exit,
        failed.text()
    );
    ensure!(
        lab.marker.try_exists()?,
        "a failed rescue cleared the marker"
    );
    ensure!(
        lab.guest_state()? == "stopped",
        "the guest was left running"
    );
    lab.report()
}

// The real coordinator state must not move while scenarios run in their own homes.
fn coordinator_state() -> Result<Vec<String>> {
    let state =
        PathBuf::from(env::var_os("HOME").context("HOME is unset")?).join("Library/Caches/mcu-vm");
    let mut names = Vec::new();
    for directory in [state.clone(), state.join("sessions")] {
        let Ok(entries) = fs::read_dir(&directory) else {
            continue;
        };
        for entry in entries {
            names.push(text(&entry?.path())?);
        }
    }
    names.sort();
    Ok(names)
}

// A guest left by a session from before the driver answered for itself. It is outside
// the frozen checks and needs Bun; without Bun on PATH it is reported as not run.
fn older_guest(suite: &mut Suite, bin: &Path, number: usize) -> Result<Value> {
    const NAME: &str = "older-guest-staged-forwarder";
    let Ok(bun) = super::bun() else {
        return Ok(json!({"name": NAME, "skipped": "Bun is not on PATH"}));
    };
    suite.bun = bun;
    let version = capture(Command::new(&suite.bun).arg("--version"), DEVELOPER)?;
    ensure!(version.exit == 0, "bun --version: {}", version.text());
    let version = version.stdout.trim();
    suite.readback("bun", json!({"path": suite.bun, "version": version}));
    suite.bun_uses.push(json!({
        "stagedAs": "guest $HOME/vm-tools/bun/bun in the older-guest control only",
        "startedBy": "dist/mcu-dev vm rescue-artifacts, for scripts/vm-artifacts.ts export and acknowledge",
        "source": "crates/mcu-dev/src/vm_artifact_rescue.rs",
        "bun": suite.bun,
        "version": version,
    }));
    let lab = Lab::new(suite, bin, number, true, Exporter::Forwarder)?;
    let rescued = suite.unrecorded(&Lab::command(suite)?, &lab.environment)?;
    let observed = pending_evidence(&lab, &rescued).context("older-guest control")?;
    Ok(json!({"name": NAME, "outcome": "passed", "observed": observed}))
}

pub(super) fn verify(suite: &mut Suite) -> Result<()> {
    let bin = suite.sandbox.join("rescue-bin");
    fs::create_dir_all(&bin)?;
    fs::write(bin.join("tart"), tart_stub::SCRIPT)?;
    fs::set_permissions(bin.join("tart"), fs::Permissions::from_mode(0o755))?;
    let before = coordinator_state()?;
    let mut number = 0;
    let mut lab = |suite: &Suite, pending: bool| {
        number += 1;
        Lab::new(suite, &bin, number, pending, Exporter::Driver)
    };

    // 1. A live owner holds the lease: refuse before any guest or VM command.
    let l = lab(suite, true)?;
    l.owned_by(std::process::id(), "another-owner", "live owner")?;
    l.untouched(&l.rescue(suite, &[])?, "VM workflow is owned by PID")?;

    // 2. A dead owner's stale lease is never stolen.
    let l = lab(suite, true)?;
    let mut dead = Command::new("/usr/bin/true").spawn()?;
    let pid = dead.id();
    dead.wait()?;
    l.owned_by(pid, "dead-owner", "crashed owner")?;
    l.untouched(&l.rescue(suite, &[])?, "bun run vm recover")?;

    // 3. A running guest may still be writing: refuse, and never stop a guest it did not start.
    let l = lab(suite, true)?;
    fs::write(&l.state, "running")?;
    let refused = l.rescue(suite, &[])?;
    ensure!(
        refused.exit == 1,
        "rescue exited {}: {}",
        refused.exit,
        refused.text()
    );
    let report = l.report()?;
    ensure!(
        matches("already running", failure(&report))?,
        "unexpected refusal: {report}"
    );
    ensure!(
        managed(&calls(&l.log)?).is_empty() && l.guest_state()? == "running",
        "rescue managed a guest it did not start"
    );
    ensure!(l.marker.try_exists()?, "the marker was touched");

    // 4. A failed export keeps the marker, and the VM it booted is stopped.
    let l = lab(suite, true)?;
    let failed = l.rescue(suite, &[("MCU_ARTIFACT_RUN_MAX_BYTES", "1")])?;
    let report = stopped_and_retained(&l, &failed)?;
    ensure!(
        report["outcome"] == "failed" && report["markerRetained"] == true,
        "unexpected failed-export report: {report}"
    );
    l.used(&report)?;
    ensure!(
        managed(&calls(&l.log)?).last() == Some(&"stop"),
        "the booted guest was not stopped last"
    );

    // 5. A corrupt object fails host verification: no acknowledgement, marker kept, VM stopped.
    let l = lab(suite, true)?;
    let failed = l.rescue(suite, &[("STUB_CORRUPT_EXPORT", "1")])?;
    let report = stopped_and_retained(&l, &failed)?;
    ensure!(
        matches("corrupt artifact object", failure(&report))?,
        "corruption was not detected: {report}"
    );
    l.used(&report)?;
    ensure!(
        !calls(&l.log)?.iter().any(|call| {
            let script = call.join(" ");
            Exporter::Driver.acknowledges(&script) || Exporter::Forwarder.acknowledges(&script)
        }),
        "an unverified export was acknowledged"
    );

    // 6. Pending evidence is exported, verified and acknowledged.
    let l = lab(suite, true)?;
    let rescued = l.rescue(suite, &[])?;
    let observed = pending_evidence(&l, &rescued)?;
    suite.readback("rescued-evidence", observed);

    // 7. Nothing pending: nothing exported, nothing changed, VM stopped.
    let l = lab(suite, false)?;
    let idle = l.rescue(suite, &[])?;
    ensure!(idle.exit == 0, "idle rescue failed: {}", idle.text());
    ensure!(
        l.report()?["outcome"] == "nothing_pending",
        "idle rescue reported an export"
    );
    for entry in fs::read_dir(&l.out)? {
        let name = entry?.file_name();
        ensure!(
            !name.to_string_lossy().starts_with("rescue-"),
            "idle rescue exported {name:?}"
        );
    }
    ensure!(l.guest_state()? == "stopped", "the guest was left running");

    let control = older_guest(suite, &bin, number + 1)?;
    suite.controls.push(control);

    let after = coordinator_state()?;
    ensure!(
        before == after,
        "rescue scenarios changed the real coordinator state: {before:?} -> {after:?}"
    );
    suite.readback("coordinator-state-unchanged", json!(after));
    Ok(())
}
