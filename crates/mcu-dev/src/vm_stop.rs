//! `vm stop`: stops the one managed guest and records the session as the coordinator does.

use super::{provenance, vm_lease::Lease};
use anyhow::{Context, Result, anyhow, bail, ensure};
use indexmap::IndexMap;
use serde::Serialize;
use serde_json::{Value, json};
use std::{
    env, fs,
    io::{Read, Write},
    os::unix::process::ExitStatusExt,
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::atomic::{AtomicI32, Ordering::SeqCst},
    thread,
    time::{Duration, Instant},
};

/// One row of `tart list`, with its fields in the order Tart printed them.
type Row = IndexMap<String, Value>;

/// The architecture name the coordinator's runtime reported to its child processes.
const ARCHITECTURE: &str = if cfg!(target_arch = "aarch64") {
    "arm64"
} else {
    "x64"
};

/// The `tart stop` this process is waiting for, or 0.
static STOPPING: AtomicI32 = AtomicI32::new(0);

/// An interrupt ends the stop in progress. The command itself continues, so the final
/// inventory, the result and the lease release still happen.
extern "C" fn interrupt(_signal: libc::c_int) {
    let child = STOPPING.load(SeqCst);
    if child != 0 {
        // SAFETY: `kill` is async-signal-safe.
        unsafe { libc::kill(child, libc::SIGTERM) };
    }
}

#[derive(Serialize)]
struct Step {
    name: &'static str,
    exit: i32,
    ms: u64,
    log: PathBuf,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Timings {
    wall_ms: u64,
}

#[derive(Serialize)]
struct SessionResult<'a> {
    vm: &'a str,
    source: &'a Value,
    timings: Timings,
    coverage: &'static str,
    action: &'static str,
    suites: &'a [String],
    outcome: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    failure: Option<&'a str>,
    steps: &'a [Step],
    inventory: &'a [Row],
}

/// Waits for `child` and returns its exit code. After `limit` it is sent SIGTERM once.
fn wait(child: &mut Child, limit: Duration) -> Result<i32> {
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
    Ok(status
        .code()
        .unwrap_or_else(|| 128 + status.signal().unwrap_or(0)))
}

fn inventory(token: &str) -> Result<Vec<Row>> {
    let mut child = Command::new("tart")
        .args(["list", "--format", "json"])
        .env("ANTHROPIC_API_KEY", "")
        .env("MCU_VM_LEASE", token)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .context("tart inventory failed")?;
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
            bytes
        })
    });
    let code = wait(&mut child, Duration::from_secs(10))?;
    let [stdout, stderr] = readers.map(|reader| {
        reader
            .join()
            .map_err(|_| anyhow!("tart inventory reader failed"))
    });
    ensure!(
        code == 0,
        "tart inventory failed: {}",
        String::from_utf8_lossy(&stderr?)
    );
    Ok(serde_json::from_slice(&stdout?)?)
}

fn running(rows: &[Row], vm: &str) -> bool {
    rows.iter().any(|row| {
        row.get("Name").and_then(Value::as_str) == Some(vm)
            && row.get("State").and_then(Value::as_str) == Some("running")
    })
}

fn stop(root: &Path, directory: &Path, vm: &str, token: &str, steps: &mut Vec<Step>) -> Result<()> {
    let log = directory.join("stop.log");
    let started = Instant::now();
    println!("stop → {}", log.display());
    let output = fs::File::create(&log)?;
    let mut child = Command::new("tart")
        .args(["stop", vm, "--timeout", "30"])
        .current_dir(root)
        .env("MCU_HOST_CHECK_ARCH", ARCHITECTURE)
        .env("ANTHROPIC_API_KEY", "")
        .env("MCU_NATIVE_DISTRIBUTION_SESSION", "")
        .env("MCU_VM_LEASE", token)
        .stdin(Stdio::null())
        .stdout(output.try_clone()?)
        .stderr(output)
        .spawn()?;
    STOPPING.store(child.id() as i32, SeqCst);
    let exit = wait(&mut child, Duration::from_secs(60));
    STOPPING.store(0, SeqCst);
    let exit = exit?;
    steps.push(Step {
        name: "stop",
        exit,
        ms: started.elapsed().as_millis() as u64,
        log: log.clone(),
    });
    ensure!(exit == 0, "stop: exit {exit}; see {}", log.display());
    Ok(())
}

/// Runs `vm stop [VERSION] [extra...]` in the checkout `root` and returns the exit status.
///
/// `version` is the registry's one managed version. The arguments are read as the
/// coordinator read them: the version defaults to the managed one, a first argument that
/// starts with `--` is an extra, and extras are only recorded.
pub(super) fn run(root: &Path, version: &str, args: &[String]) -> Result<i32> {
    let started = Instant::now();
    let (requested, suites) = match args.split_first() {
        Some((first, rest)) if !first.starts_with("--") => (first.as_str(), rest),
        _ => (version, args),
    };
    ensure!(
        requested.strip_prefix("mcu-macos-").unwrap_or(requested) == version,
        "Unmanaged VM {requested}. Use one of {version}; duplicate/golden/feature VMs are forbidden."
    );
    let vm = format!("mcu-macos-{version}");
    let lease = Lease::acquire(&format!("stop {vm} {}", suites.join(" ")))?;
    for signal in [libc::SIGINT, libc::SIGTERM] {
        // SAFETY: the handler reads one atomic and calls `kill`.
        unsafe { libc::signal(signal, interrupt as *const () as libc::sighandler_t) };
    }
    let directory = env::home_dir()
        .context("missing home directory")?
        .join("Library/Caches/mcu-vm/sessions")
        .join(
            chrono::Utc::now()
                .format("%Y-%m-%dT%H-%M-%S-%3fZ")
                .to_string(),
        );
    fs::create_dir_all(&directory)?;
    let source = provenance::snapshot(root)?;
    fs::write(
        directory.join("source-snapshot.json"),
        serde_json::to_string_pretty(&source)?,
    )?;

    let mut steps = Vec::new();
    let mut failure = None;
    let stopped = inventory(&lease.token).and_then(|rows| {
        if running(&rows, &vm) {
            stop(root, &directory, &vm, &lease.token, &mut steps)
        } else {
            Ok(())
        }
    });
    if let Err(error) = stopped {
        failure = Some(format!("Error: {error:#}"));
    }
    // Without a final inventory there is no readback, and so no result.
    let rows = inventory(&lease.token)?;
    if provenance::snapshot(root)?["digest"] != source["digest"] {
        failure.get_or_insert("Source changed during session; coverage receipt invalid".into());
    }
    if running(&rows, &vm) {
        failure.get_or_insert("Guest still running after stop".into());
    }

    let result = directory.join("result.json");
    fs::write(
        &result,
        serde_json::to_string_pretty(&SessionResult {
            vm: &vm,
            source: &source,
            timings: Timings {
                wall_ms: started.elapsed().as_millis() as u64,
            },
            coverage: "not-applicable",
            action: "stop",
            suites,
            outcome: if failure.is_some() {
                "failed"
            } else {
                "passed"
            },
            failure: failure.as_deref(),
            steps: &steps,
            inventory: &rows,
        })?,
    )?;
    let mut receipt = Command::new(env::current_exe()?)
        .args(["preparation", "last-result", "--source-checkout"])
        .arg(root)
        .current_dir(root)
        .env("MCU_VM_LEASE", &lease.token)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()?;
    let request = json!({"directory": directory, "sourceDigest": source["digest"]});
    receipt
        .stdin
        .take()
        .context("preparation last-result has no input")?
        .write_all(request.to_string().as_bytes())?;
    let receipt = receipt.wait_with_output()?;
    if !receipt.status.success() {
        let message = String::from_utf8_lossy(&receipt.stderr);
        match message.trim() {
            "" => bail!("preparation last-result exited {}", receipt.status),
            message => bail!("{message}"),
        }
    }
    println!("{}", result.display());
    Ok(i32::from(failure.is_some()))
}
