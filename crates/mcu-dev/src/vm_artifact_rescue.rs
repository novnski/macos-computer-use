//! `vm rescue-artifacts`: under the workflow lease, export the evidence an interrupted session
//! left in the guest, verify it on the host, acknowledge it in the guest and stop the VM this
//! command booted. Failure contract: docs/features/vm-artifacts.md, "Rescuing an interrupted
//! session".

use super::vm_lease::Lease;
use anyhow::{Context, Result, anyhow, bail, ensure};
use indexmap::IndexMap;
use serde::Serialize;
use serde_json::Value;
use std::{
    env, fs,
    io::Read,
    os::unix::process::CommandExt,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::atomic::{AtomicI32, Ordering::SeqCst},
    thread,
    time::{Duration, Instant},
};

/// A JSON object with its fields in the order they were written.
type Fields = IndexMap<String, Value>;

const SHARED: &str = "/Volumes/My Shared Files";
const REPOSITORY: &str = r#""$HOME/macos-computer-use""#;
/// The guest runs the tools the interrupted session staged; nothing is synced or rebuilt.
/// A session from before the driver could answer for itself left this forwarder (or, older
/// still, the script exporter behind the same name).
const STAGED_FORWARDER: &str =
    r#"MACOS_COMPUTER_USE_E2E_VM=1 "$HOME/vm-tools/bun/bun" scripts/vm-artifacts.ts"#;
/// What sessions themselves run in the guest.
const GUEST_DRIVER: &str = "MACOS_COMPUTER_USE_E2E_VM=1 ./dist/mcu-dev artifacts";
const GUEST_LIMIT: Duration = Duration::from_secs(120);

/// The first interrupt received, or 0.
static INTERRUPTED: AtomicI32 = AtomicI32::new(0);
/// The interrupt the rescue has noticed, or 0.
static NOTICED: AtomicI32 = AtomicI32::new(0);

/// An interrupt is remembered, not obeyed at once. The stop, the report and the lease
/// release still happen.
extern "C" fn interrupt(signal: libc::c_int) {
    let _ = INTERRUPTED.compare_exchange(0, signal, SeqCst, SeqCst);
}

/// Notices a remembered interrupt. As in the coordinator, this happens only after host work
/// the rescue waited for: the capacity check, a pause between boot attempts and the host
/// verification. An interrupt during a guest command is therefore not acted on when that
/// command ends: an export in progress finishes and is verified, and the next guest command,
/// the acknowledgement, is refused.
fn notice() {
    NOTICED.store(INTERRUPTED.load(SeqCst), SeqCst);
}

fn live() -> Result<()> {
    match NOTICED.load(SeqCst) {
        0 => Ok(()),
        libc::SIGINT => bail!("rescue interrupted by SIGINT"),
        _ => bail!("rescue interrupted by SIGTERM"),
    }
}

/// Which of the guest's own tools exports and acknowledges. It is chosen once, before
/// anything is written, and never changed: a failed export or acknowledgement is not tried
/// again with the other tool.
#[derive(Clone, Copy)]
enum GuestTool {
    Driver,
    StagedForwarder,
}

impl GuestTool {
    fn name(self) -> &'static str {
        match self {
            Self::Driver => "driver",
            Self::StagedForwarder => "staged-forwarder",
        }
    }

    fn command(self) -> &'static str {
        match self {
            Self::Driver => GUEST_DRIVER,
            Self::StagedForwarder => STAGED_FORWARDER,
        }
    }
}

#[derive(Clone, Serialize)]
#[serde(untagged)]
enum Detail {
    Text(String),
    Fields(Fields),
}

#[derive(Serialize)]
struct Step {
    name: &'static str,
    ms: u64,
    detail: Detail,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Report {
    vm: String,
    action: &'static str,
    started_at: String,
    outcome: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    marker_before: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    guest_tool: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    export: Option<PathBuf>,
    #[serde(skip_serializing_if = "Option::is_none")]
    verified: Option<Fields>,
    #[serde(skip_serializing_if = "Option::is_none")]
    marker_after: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    failure: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    marker_retained: Option<bool>,
    steps: Vec<Step>,
    inventory: Vec<Fields>,
    finished_at: String,
}

#[derive(Serialize)]
struct Summary<'a> {
    outcome: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    failure: Option<&'a str>,
}

/// An error as the coordinator's report worded it: its runtime named a timed-out process
/// call a `SystemError`, and every other failure an `Error`.
fn describe(error: &anyhow::Error) -> String {
    let message = format!("{error:#}");
    if message.starts_with("spawnSync ") && message.ends_with(" ETIMEDOUT") {
        format!("SystemError: {message}")
    } else {
        format!("Error: {message}")
    }
}

fn now() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

/// Runs `command` to its end and returns its output. After `limit` it is sent SIGTERM once
/// and the run counts as timed out.
fn finish(command: &mut Command, limit: Duration) -> Result<(Option<i32>, bool, String, String)> {
    let mut child = command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()?;
    let readers = [
        child
            .stdout
            .take()
            .map(|pipe| Box::new(pipe) as Box<dyn Read + Send>),
        child
            .stderr
            .take()
            .map(|pipe| Box::new(pipe) as Box<dyn Read + Send>),
    ]
    .map(|pipe| {
        thread::spawn(move || {
            let mut bytes = Vec::new();
            pipe.map(|mut pipe| pipe.read_to_end(&mut bytes));
            String::from_utf8_lossy(&bytes).into_owned()
        })
    });
    let deadline = Instant::now() + limit;
    let mut expired = false;
    let status = loop {
        if let Some(status) = child.try_wait()? {
            break status;
        }
        if !expired && Instant::now() >= deadline {
            expired = true;
            // SAFETY: the child has not been reaped, so the process ID is still its own.
            unsafe { libc::kill(child.id() as i32, libc::SIGTERM) };
        }
        thread::sleep(Duration::from_millis(20));
    };
    let [stdout, stderr] = readers.map(|reader| reader.join().unwrap_or_default());
    Ok((status.code(), expired, stdout, stderr))
}

/// Runs Tart and returns its standard output, failing as the coordinator's process call did.
fn tart(token: &str, args: &[&str], limit: Duration) -> Result<String> {
    let mut command = Command::new("tart");
    command
        .args(args)
        .env("ANTHROPIC_API_KEY", "")
        .env("MCU_VM_LEASE", token);
    let (code, expired, stdout, stderr) = finish(&mut command, limit)?;
    ensure!(!expired, "spawnSync tart ETIMEDOUT");
    ensure!(
        code == Some(0),
        "Command failed: tart {}\n{stderr}",
        args.join(" ")
    );
    Ok(stdout)
}

/// Runs one of the driver's own artifact commands on the host and returns its output. They
/// need no key, so the caller's does not travel to them.
fn artifacts(action: &str, path: Option<&Path>) -> Result<String> {
    let driver = env::current_exe()?;
    let mut command = Command::new(&driver);
    command
        .args(["artifacts", action])
        .args(path)
        .env_remove("ANTHROPIC_API_KEY");
    let (code, _, stdout, stderr) = finish(&mut command, Duration::from_secs(4 * 3600))?;
    ensure!(
        code == Some(0),
        "Command failed: {} artifacts {action}{}\n{stderr}",
        driver.display(),
        path.map(|path| format!(" {}", path.display()))
            .unwrap_or_default()
    );
    Ok(stdout)
}

/// The inventory needs neither the caller's key nor the lease token, so it gets neither.
fn inventory() -> Result<Vec<Fields>> {
    let mut command = Command::new("tart");
    command
        .args(["list", "--format", "json"])
        .env("ANTHROPIC_API_KEY", "");
    let (code, expired, stdout, stderr) =
        finish(&mut command, Duration::from_secs(10)).context("tart inventory failed")?;
    ensure!(
        code == Some(0) && !expired,
        "tart inventory failed: {stderr}"
    );
    Ok(serde_json::from_str(&stdout)?)
}

fn text<'a>(row: &'a Fields, key: &str) -> &'a str {
    row.get(key).and_then(Value::as_str).unwrap_or_default()
}

fn timed(
    steps: &mut Vec<Step>,
    name: &'static str,
    run: impl FnOnce() -> Result<Detail>,
) -> Result<Detail> {
    let started = Instant::now();
    let detail = run()?;
    steps.push(Step {
        name,
        ms: started.elapsed().as_millis() as u64,
        detail: detail.clone(),
    });
    Ok(detail)
}

struct Rescue<'a> {
    vm: &'a str,
    token: &'a str,
    out: &'a Path,
    stamp: &'a str,
}

impl Rescue<'_> {
    fn guest(&self, script: &str, limit: Duration) -> Result<String> {
        live()?;
        let output = tart(
            self.token,
            &["exec", self.vm, "/bin/zsh", "-lc", script],
            limit,
        )?;
        live()?;
        Ok(output)
    }

    fn marker(&self) -> Result<Detail> {
        let script = format!(
            "test -e {REPOSITORY}/artifacts/.vm-export-pending && echo pending || echo clear"
        );
        Ok(Detail::Text(
            self.guest(&script, GUEST_LIMIT)?.trim().to_string(),
        ))
    }

    /// Asks the guest, without changing it, which of its tools exports and acknowledges: its
    /// driver when that answers for itself, otherwise the forwarder its session staged. Any
    /// other answer fails the rescue before an export is started.
    fn tool(&self) -> Result<GuestTool> {
        let script = format!(
            r#"cd {REPOSITORY} && if [ -x dist/mcu-dev ] && api=$(./dist/mcu-dev artifacts guest-api 2>/dev/null) && [ "$api" = '{api}' ]; then echo driver; elif [ -f scripts/vm-artifacts.ts ] && [ -x "$HOME/vm-tools/bun/bun" ]; then echo staged-forwarder; else echo none; fi"#,
            api = super::artifact_capacity::GUEST_API
        );
        match self.guest(&script, GUEST_LIMIT)?.trim() {
            "driver" => Ok(GuestTool::Driver),
            "staged-forwarder" => Ok(GuestTool::StagedForwarder),
            answer => bail!("guest artifact tools could not be identified: {answer}"),
        }
    }

    /// Everything up to the stop. Returns the outcome when no step failed.
    fn attempt(
        &self,
        report: &mut Report,
        steps: &mut Vec<Step>,
        booted: &mut bool,
    ) -> Result<&'static str> {
        let (vm, out) = (self.vm, self.out);
        let rows = inventory()?;
        let named = |keep: &dyn Fn(&Fields) -> bool| {
            let names: Vec<_> = rows
                .iter()
                .filter(|row| keep(row))
                .map(|row| text(row, "Name"))
                .collect();
            names.join(", ")
        };
        let extra = named(&|row| text(row, "Name").starts_with("mcu-") && text(row, "Name") != vm);
        ensure!(extra.is_empty(), "Redundant project VM(s): {extra}");
        let running = |row: &Fields| text(row, "State") == "running";
        ensure!(
            !rows
                .iter()
                .any(|row| running(row) && text(row, "Name") == vm),
            "{vm} is already running. A crashed session's suites may still be writing; stop it only after verifying its owner is dead, then rescue."
        );
        let others = named(&running);
        ensure!(others.is_empty(), "Stop the existing VM first: {others}");

        timed(steps, "capacity", || {
            let mut usage: Fields = serde_json::from_str(&artifacts("preflight", Some(out))?)?;
            usage.retain(|key, _| key == "payloadBytes" || key == "metadataBytes");
            Ok(Detail::Fields(usage))
        })?;
        fs::create_dir_all(out)?;
        notice();
        timed(steps, "boot", || {
            // Only the exchange share: the guest's own tools and repository run the export.
            let mut machine = Command::new("tart");
            machine
                .args(["run", vm, "--no-clipboard", "--no-graphics"])
                .arg(format!("--dir=out:{}", out.display()))
                .env("ANTHROPIC_API_KEY", "")
                .env("MCU_VM_LEASE", self.token)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null());
            // SAFETY: `setsid` is async-signal-safe. The VM must outlive this command's
            // terminal and process group until the stop below ends it.
            unsafe {
                machine.pre_exec(|| {
                    libc::setsid();
                    Ok(())
                });
            }
            machine.spawn()?;
            *booted = true;
            let deadline = Instant::now() + Duration::from_secs(240);
            while Instant::now() < deadline {
                live()?;
                if self
                    .guest("echo ready", Duration::from_secs(5))
                    .is_ok_and(|answer| answer.trim() == "ready")
                {
                    return Ok(Detail::Text("ready".into()));
                }
                thread::sleep(Duration::from_secs(2));
                notice();
            }
            Err(anyhow!("{vm} did not answer through the Tart Guest Agent"))
        })?;
        let Detail::Text(before) = timed(steps, "marker-before", || self.marker())? else {
            unreachable!("a marker state is text")
        };
        report.marker_before = Some(before.clone());
        if before != "pending" {
            return Ok("nothing_pending");
        }

        let mut tool = GuestTool::StagedForwarder;
        timed(steps, "guest-tools", || {
            tool = self.tool()?;
            Ok(Detail::Text(tool.name().into()))
        })?;
        report.guest_tool = Some(tool.name());
        let command = tool.command();
        let run = format!("rescue-{}", self.stamp);
        let host_run = out.join(&run);
        report.export = Some(host_run.clone());
        let policy: Vec<String> = serde_json::from_str(&artifacts("policy", None)?)?;
        let policy = if policy.is_empty() {
            String::new()
        } else {
            format!("{}; ", policy.join("; "))
        };
        timed(steps, "export", || {
            let script = format!(
                r#"{policy}cd {REPOSITORY} && {command} export {REPOSITORY}/artifacts "{SHARED}/out/{run}""#
            );
            Ok(Detail::Text(
                self.guest(&script, Duration::from_secs(30 * 60))?,
            ))
        })?;
        let Detail::Fields(verified) = timed(steps, "host-verify", || {
            let mut receipt: Fields = serde_json::from_str(&artifacts("verify", Some(&host_run))?)?;
            receipt.shift_remove("message");
            Ok(Detail::Fields(receipt))
        })?
        else {
            unreachable!("a verification receipt is an object")
        };
        report.verified = Some(verified);
        notice();
        timed(steps, "acknowledge", || {
            let script = format!(
                r#"cd {REPOSITORY} && {command} acknowledge {REPOSITORY}/artifacts "{SHARED}/out/{run}/artifacts.json""#
            );
            Ok(Detail::Text(self.guest(&script, GUEST_LIMIT)?))
        })?;
        let Detail::Text(after) = timed(steps, "marker-after", || self.marker())? else {
            unreachable!("a marker state is text")
        };
        report.marker_after = Some(after.clone());
        ensure!(
            after == "clear",
            "pending marker still present after acknowledgement"
        );
        Ok("passed")
    }
}

/// Runs `vm rescue-artifacts [VERSION]` and returns the exit status.
///
/// `version` is the registry's one managed version. As in the coordinator, the version
/// defaults to the managed one, a first argument that starts with `--` is not a version,
/// and further arguments are ignored.
pub(super) fn run(version: &str, args: &[String]) -> Result<i32> {
    let requested = match args.first() {
        Some(first) if !first.starts_with("--") => first.as_str(),
        _ => version,
    };
    ensure!(
        requested.strip_prefix("mcu-macos-").unwrap_or(requested) == version,
        "Unmanaged VM {requested}. Use one of {version}; duplicate/golden/feature VMs are forbidden."
    );
    let vm = format!("mcu-macos-{version}");
    // Refuses while another owner is live, and never steals a stale lease.
    let lease = Lease::acquire(&format!("rescue-artifacts {vm}"))?;
    let state = env::home_dir()
        .context("missing home directory")?
        .join("Library/Caches/mcu-vm");
    let sessions = state.join("sessions");
    artifacts("session-preflight", Some(&sessions))?;
    let stamp = chrono::Utc::now()
        .format("%Y-%m-%dT%H-%M-%S-%3fZ")
        .to_string();
    let directory = sessions.join(&stamp);
    fs::create_dir_all(&directory)?;
    let out = state.join(&vm).join("out");
    let mut report = Report {
        vm: vm.clone(),
        action: "rescue-artifacts",
        started_at: now(),
        outcome: "failed",
        marker_before: None,
        guest_tool: None,
        export: None,
        verified: None,
        marker_after: None,
        failure: None,
        marker_retained: None,
        steps: Vec::new(),
        inventory: Vec::new(),
        finished_at: String::new(),
    };
    for signal in [libc::SIGINT, libc::SIGTERM] {
        // SAFETY: the handler only stores into an atomic.
        unsafe { libc::signal(signal, interrupt as *const () as libc::sighandler_t) };
    }
    let rescue = Rescue {
        vm: &vm,
        token: &lease.token,
        out: &out,
        stamp: &stamp,
    };
    let (mut steps, mut booted) = (Vec::new(), false);
    match rescue.attempt(&mut report, &mut steps, &mut booted) {
        Ok(outcome) => report.outcome = outcome,
        Err(error) => report.failure = Some(describe(&error)),
    }
    // Always stop the VM this command booted, and only that one.
    if booted {
        let stopped = timed(&mut steps, "stop", || {
            let limit = Duration::from_secs(60);
            Ok(Detail::Text(tart(
                &lease.token,
                &["stop", &vm, "--timeout", "30"],
                limit,
            )?))
        });
        if let Err(error) = stopped {
            report
                .failure
                .get_or_insert(format!("stop failed: {}", describe(&error)));
            report.outcome = "failed";
        }
    }
    // Without a final inventory there is no readback, and so no report.
    let rows = inventory()?;
    if booted
        && rows
            .iter()
            .any(|row| text(row, "Name") == vm && text(row, "State") == "running")
    {
        report
            .failure
            .get_or_insert("Guest still running after stop".into());
        report.outcome = "failed";
    }
    // Retained unless read back as clear; a lost acknowledgement reply proves nothing.
    if report.marker_before.as_deref() == Some("pending")
        && report.outcome != "passed"
        && report.marker_after.as_deref() != Some("clear")
    {
        report.marker_retained = Some(true);
    }
    report.steps = steps;
    report.inventory = rows;
    report.finished_at = now();
    for signal in [libc::SIGINT, libc::SIGTERM] {
        // SAFETY: restores the default disposition.
        unsafe { libc::signal(signal, libc::SIG_DFL) };
    }
    let written = serde_json::to_string_pretty(&report)?;
    fs::write(directory.join("rescue.json"), &written)?;
    let result = directory.join("result.json");
    fs::write(&result, &written)?;
    println!("{}", result.display());
    println!(
        "{}",
        serde_json::to_string(&Summary {
            outcome: report.outcome,
            failure: report.failure.as_deref(),
        })?
    );
    Ok(i32::from(report.outcome == "failed"))
}
