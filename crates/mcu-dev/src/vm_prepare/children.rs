//! Child processes of a host preparation session. Each runs in its own process group, so a
//! cancellation, a time limit or an exceeded evidence budget stops the whole group.
use super::{Session, Step};
use crate::build_process;
use anyhow::{Context, Result, bail, ensure};
use indexmap::IndexMap;
use serde_json::{Value, json};
use std::{
    env, fs,
    io::{Read, Seek, Write},
    os::unix::process::{CommandExt, ExitStatusExt},
    path::Path,
    process::{Child, Command, ExitStatus, Stdio},
    thread,
    time::{Duration, Instant},
};

/// One inventory row with the keys in the order tart printed them.
pub(super) type Row = IndexMap<String, Value>;

const STEP_LIMIT: Duration = Duration::from_secs(4 * 3600);
const BUDGET_INTERVAL: Duration = Duration::from_secs(2);
const GRACE: Duration = Duration::from_secs(10);

struct Finished {
    code: i32,
    stdout: Vec<u8>,
    stderr: Vec<u8>,
}

fn code(status: ExitStatus) -> i32 {
    status
        .code()
        .unwrap_or_else(|| 128 + status.signal().unwrap_or(0))
}
fn text(bytes: &[u8]) -> String {
    String::from_utf8_lossy(bytes).trim().to_owned()
}

/// Wait for a child in its own group. `stop` is asked on every turn. Once it answers yes the
/// group gets SIGTERM, and SIGKILL if it is still there after the grace period.
fn wait(child: &mut Child, mut stop: impl FnMut() -> bool) -> Result<ExitStatus> {
    let group = -(child.id() as i32);
    let mut stopped: Option<Instant> = None;
    loop {
        if let Some(status) = child.try_wait()? {
            return Ok(status);
        }
        match stopped {
            None if stop() => {
                unsafe { libc::kill(group, libc::SIGTERM) };
                stopped = Some(Instant::now());
            }
            Some(at) if at.elapsed() >= GRACE => {
                unsafe { libc::kill(group, libc::SIGKILL) };
                stopped = Some(Instant::now());
            }
            _ => {}
        }
        thread::sleep(Duration::from_millis(50));
    }
}

/// Run a helper to completion. Its output goes to unnamed files, so it can never fill a pipe.
fn capture(
    command: &mut Command,
    input: Option<&[u8]>,
    limit: Duration,
    cancellable: bool,
) -> Result<Finished> {
    let (mut out, mut err) = (tempfile::tempfile()?, tempfile::tempfile()?);
    let mut child = command
        .stdin(if input.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(out.try_clone()?)
        .stderr(err.try_clone()?)
        .process_group(0)
        .spawn()
        .with_context(|| format!("start {}", command.get_program().display()))?;
    if let (Some(bytes), Some(mut pipe)) = (input, child.stdin.take()) {
        // A helper that exits without reading reports its own failure below.
        let _ = pipe.write_all(bytes);
    }
    let started = Instant::now();
    let status = wait(&mut child, || {
        started.elapsed() >= limit || (cancellable && build_process::cancellation().is_some())
    })?;
    let mut finished = Finished {
        code: code(status),
        stdout: Vec::new(),
        stderr: Vec::new(),
    };
    out.rewind()?;
    out.read_to_end(&mut finished.stdout)?;
    err.rewind()?;
    err.read_to_end(&mut finished.stderr)?;
    Ok(finished)
}

/// The version string the outer coordinator reports as `Bun.version`. Receipts hash it, so a
/// native and a legacy session can only reuse each other's receipt if both report the same one.
pub(super) fn coordinator_bun() -> Result<String> {
    let done = capture(
        Command::new("bun")
            .args(["-e", "process.stdout.write(Bun.version)"])
            .env("ANTHROPIC_API_KEY", ""),
        None,
        Duration::from_secs(30),
        true,
    )
    .context(
        "bun is required to report the coordinator toolchain and to start the package checks",
    )?;
    let version = text(&done.stdout);
    ensure!(
        done.code == 0 && !version.is_empty(),
        "bun did not report its version: {}",
        text(&done.stderr)
    );
    Ok(version)
}

/// Storage admission prints a report. Run it as a child so that never reaches this command's
/// output.
pub(super) fn owned_storage(root: &Path, token: &str) -> Result<()> {
    let done = capture(
        Command::new(env::current_exe()?)
            .args(["vm", "--source-checkout"])
            .arg(root)
            .arg("check-storage")
            .current_dir(root)
            .env("ANTHROPIC_API_KEY", "")
            .env("MCU_VM_LEASE", token),
        None,
        Duration::from_secs(600),
        true,
    )?;
    ensure!(done.code == 0, "{}", text(&done.stderr));
    Ok(())
}

pub(super) fn inventory() -> Result<Vec<Row>> {
    let done = capture(
        Command::new("tart")
            .args(["list", "--format", "json"])
            .env("ANTHROPIC_API_KEY", ""),
        None,
        Duration::from_secs(10),
        false,
    )?;
    ensure!(
        done.code == 0,
        "tart inventory failed: {}",
        text(&done.stderr)
    );
    Ok(serde_json::from_slice(&done.stdout)?)
}

impl Session<'_> {
    fn environment<'c>(&self, command: &'c mut Command) -> &'c mut Command {
        command
            .current_dir(self.root)
            .env("ANTHROPIC_API_KEY", "")
            .env("MCU_VM_LEASE", self.token)
    }

    /// One operation of the existing native preparation command, with the session's identity.
    pub(super) fn receipt(&self, operation: &str, mut body: Value) -> Result<Vec<u8>> {
        body["directory"] = json!(self.directory);
        body["sourceDigest"] = json!(self.digest);
        // Without a Bun version the receipt command works natively and names no JavaScript runtime.
        match self.bun {
            Some(bun) => body["bun"] = json!(bun),
            None => body["toolchain"] = json!("native"),
        }
        body["architecture"] = json!(architecture());
        let mut command = Command::new(env::current_exe()?);
        command
            .args(["preparation", operation, "--source-checkout"])
            .arg(self.root);
        let done = capture(
            self.environment(&mut command),
            Some(&serde_json::to_vec(&body)?),
            STEP_LIMIT,
            // The latest-result pointer is bookkeeping for a session that already ended.
            operation != "last-result",
        )?;
        if done.code != 0 {
            let reason = text(&done.stderr);
            if reason.is_empty() {
                bail!("preparation {operation} exited {}", done.code);
            }
            bail!("{reason}");
        }
        Ok(done.stdout)
    }

    /// Run one host step into its log. The evidence budget is read every two seconds. A step
    /// with several commands runs them in order and stops at the first that fails.
    pub(super) fn step(&mut self, name: &'static str, commands: Vec<Command>) -> Result<()> {
        ensure!(
            build_process::cancellation().is_none(),
            "Session interrupted"
        );
        let log = self.directory.join(format!("{name}.log"));
        println!("{name} → {}", log.display());
        let output = fs::File::create(&log)?;
        let started = Instant::now();
        let (mut next, mut budget, mut exit) = (started + BUDGET_INTERVAL, None, 0);
        for mut command in commands {
            // A signal between two commands must not let the step count as passed.
            if let Some(signal) = build_process::cancellation() {
                exit = signal;
            }
            if exit != 0 || budget.is_some() {
                break;
            }
            self.environment(&mut command)
                .env("MCU_HOST_CHECK_ARCH", architecture())
                .env("MCU_NATIVE_DISTRIBUTION_SESSION", "")
                .stdin(Stdio::null())
                .stdout(output.try_clone()?)
                .stderr(output.try_clone()?)
                .process_group(0);
            if name == "build" {
                command.env("MCU_PRODUCT_BUILD_PHASE_DIRECTORY", self.directory);
            }
            let mut child = command
                .spawn()
                .with_context(|| format!("start {}", command.get_program().display()))?;
            let status = wait(&mut child, || {
                if budget.is_none() && Instant::now() >= next {
                    next = Instant::now() + BUDGET_INTERVAL;
                    budget = mcu_artifacts::run_metadata(self.directory)
                        .err()
                        .map(|error| format!("{error:#}"));
                }
                budget.is_some()
                    || started.elapsed() >= STEP_LIMIT
                    || build_process::cancellation().is_some()
            })?;
            exit = code(status);
        }
        self.steps.push(Step {
            name,
            exit,
            ms: started.elapsed().as_millis() as u64,
            log: log.clone(),
        });
        if let Some(reason) = budget {
            bail!("{reason}");
        }
        ensure!(exit == 0, "{name}: exit {exit}; see {}", log.display());
        mcu_artifacts::session_capacity(self.sessions)?;
        Ok(())
    }
}

/// The coordinator's own architecture, in the names the legacy coordinator used.
fn architecture() -> &'static str {
    match env::consts::ARCH {
        "aarch64" => "arm64",
        "x86_64" => "x64",
        other => other,
    }
}
