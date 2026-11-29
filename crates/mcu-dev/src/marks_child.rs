//! Bounded child, baseline and fixture retirement for the marks foreground supervisor.
//!
//! Failure inventory, written before this module: a child outside its own session; an
//! altered exit, timeout or interruption status; a grace that an earlier stop had already
//! shortened being lengthened; descendants outside the group missed or signalled after PID
//! reuse; a sweep after a clean exit; a partial or stale result record; a foreign or
//! pre-existing process retired; identity matched by prefix or substring; any of it on the host.
mod fixtures;
mod process;

use anyhow::{Context, Result};
use serde::Serialize;
use std::{
    env, fs,
    io::{self, Read, Write},
    mem::size_of,
    os::unix::{
        fs::OpenOptionsExt,
        process::{CommandExt, ExitStatusExt},
    },
    path::{Component, Path},
    process::Command,
    ptr,
    time::{Duration, Instant},
};

const USAGE: &str = "guest-only:
mcu-dev marks-child run ROOT SECONDS RESULT '<shell command>'
mcu-dev marks-child snapshot ROOT
mcu-dev marks-child retire ROOT marks|marks-electron   (baseline JSON on stdin)
mcu-dev marks-child verify PID EXECUTABLE [STATE_PATH]";
const CEILING: u64 = 14_400;
const TIMEOUT_GRACE: Duration = Duration::from_secs(5);
const INTERRUPT_GRACE: Duration = Duration::from_millis(250);

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Record {
    phase: &'static str,
    supervisor_pid: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pid: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    code: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    timed_out: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    failure: Option<String>,
}

fn in_test_vm() -> bool {
    let mut present: libc::c_int = 0;
    let mut len = size_of::<libc::c_int>();
    env::var_os("MACOS_COMPUTER_USE_E2E_VM").as_deref() == Some("1".as_ref())
        && unsafe {
            libc::sysctlbyname(
                c"kern.hv_vmm_present".as_ptr(),
                (&mut present as *mut libc::c_int).cast(),
                &mut len,
                ptr::null_mut(),
                0,
            )
        } == 0
        && present == 1
}

/// Paths are compared as text with the command lines the suite launched, so they must
/// already be absolute and normal. Nothing here resolves a link.
fn normal(path: &str) -> bool {
    let mut rebuilt = String::new();
    for part in Path::new(path).components() {
        match part {
            Component::RootDir => {}
            Component::Normal(name) => {
                rebuilt.push('/');
                rebuilt.push_str(&name.to_string_lossy());
            }
            _ => return false,
        }
    }
    path.len() > 1 && rebuilt == path
}

/// Replace the record in one step. Only this user can read it.
fn publish(path: &str, record: &Record) -> Result<()> {
    let pending = format!("{path}.{}.tmp", std::process::id());
    let written = fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .mode(0o600)
        .open(&pending)
        .and_then(|mut file| file.write_all(&serde_json::to_vec_pretty(record)?))
        .and_then(|()| fs::rename(&pending, path));
    if written.is_err() {
        let _ = fs::remove_file(&pending);
    }
    written.with_context(|| format!("writing {path}"))
}

/// The one stop a child gets. Its tree is recorded and signalled at the first request;
/// a later request can only bring the escalation forward.
struct Stop {
    pid: i32,
    tree: Option<Vec<process::Process>>,
    escalation: Option<Instant>,
    escalated: bool,
}
impl Stop {
    fn request(&mut self, signal: i32, grace: Duration) {
        let when = Instant::now() + grace;
        if self.escalation.is_some_and(|current| when >= current) {
            return;
        }
        if self.tree.is_none() {
            let found = process::descendants(self.pid);
            process::signal_tree(self.pid, &found, signal);
            self.tree = Some(found);
        }
        self.escalation = Some(when);
    }
    fn kill(&self) {
        process::signal_tree(
            self.pid,
            self.tree.as_deref().unwrap_or_default(),
            libc::SIGKILL,
        );
    }
}

fn supervise(root: &str, limit: u64, result: &str, command: &str) -> Result<i32> {
    let record = |phase, pid, code, timed_out, failure| Record {
        phase,
        supervisor_pid: std::process::id(),
        pid,
        code,
        timed_out,
        failure,
    };
    // Before the child exists: the path is writable and no earlier run's record remains.
    publish(result, &record("starting", None, None, None, None))?;
    // Registered before the spawn, so no interruption is lost in between.
    let events = process::Events::new()?;
    let mut shell = Command::new("/bin/zsh");
    shell.args(["-c", command]).current_dir(root);
    // Match detached spawn: the child is a fresh session and process-group leader.
    unsafe {
        shell.pre_exec(|| {
            if libc::setsid() < 0 {
                Err(io::Error::last_os_error())
            } else {
                Ok(())
            }
        });
    }
    let mut child = match shell.spawn() {
        Ok(child) => child,
        Err(error) => {
            let failure = Some(format!("Error: {error}"));
            publish(
                result,
                &record("exited", None, Some(1), Some(false), failure),
            )?;
            return Ok(1);
        }
    };
    let deadline = Instant::now() + Duration::from_secs(limit);
    let mut timed_out = false;
    let mut stop = Stop {
        pid: child.id() as i32,
        tree: None,
        escalation: None,
        escalated: false,
    };
    let pid = stop.pid;
    let waited = (|| -> Result<_> {
        publish(result, &record("running", Some(pid), None, None, None))?;
        loop {
            if let Some(status) = child.try_wait()? {
                return Ok(status);
            }
            let pending = [
                (!timed_out).then_some(deadline),
                stop.escalation.filter(|_| !stop.escalated),
            ];
            match events.next(pending.into_iter().flatten().min())? {
                Some(libc::SIGCHLD) => {}
                Some(signal) => stop.request(signal, INTERRUPT_GRACE),
                None => {
                    let now = Instant::now();
                    if !timed_out && now >= deadline {
                        // Set even when an interruption already owns the stop.
                        timed_out = true;
                        stop.request(libc::SIGTERM, TIMEOUT_GRACE);
                    }
                    if !stop.escalated && stop.escalation.is_some_and(|when| now >= when) {
                        stop.kill();
                        stop.escalated = true;
                    }
                }
            }
        }
    })();
    let status = match waited {
        Ok(status) => status,
        Err(error) => {
            // The child must not outlive a supervisor that can no longer watch it.
            stop.kill();
            let _ = child.wait();
            let failure = Some(format!("Error: {error:#}"));
            let _ = publish(
                result,
                &record("exited", Some(pid), Some(1), Some(timed_out), failure),
            );
            return Err(error);
        }
    };
    // A stopped tree is swept once more. A child that was never stopped is left as it ended.
    if stop.tree.is_some() {
        stop.kill();
    }
    let code = if timed_out {
        124
    } else {
        status
            .code()
            .or_else(|| status.signal().map(|signal| 128 + signal))
            .context("marks child has no exit status")?
    };
    publish(
        result,
        &record("exited", Some(pid), Some(code), Some(timed_out), None),
    )?;
    Ok(code)
}

pub(super) fn run(args: &[String]) -> Result<i32> {
    let usage = || {
        eprintln!("{USAGE}");
        Ok(64)
    };
    if !in_test_vm() {
        return usage();
    }
    let args: Vec<&str> = args.iter().map(String::as_str).collect();
    match args[..] {
        ["run", root, seconds, result, command] => {
            let limit = seconds
                .parse::<u64>()
                .ok()
                .filter(|limit| (1..=CEILING).contains(limit) && limit.to_string() == seconds);
            let Some(limit) = limit else {
                return usage();
            };
            if !normal(root) || !normal(result) || command.is_empty() {
                return usage();
            }
            supervise(root, limit, result, command)
        }
        ["snapshot", root] if normal(root) => {
            println!("{}", serde_json::to_string(&fixtures::snapshot(root)?)?);
            Ok(0)
        }
        ["retire", root, name] if normal(root) => {
            let mut baseline = String::new();
            io::stdin().read_to_string(&mut baseline)?;
            let baseline = serde_json::from_str(&baseline).context("reading the baseline")?;
            let retired = fixtures::retire(root, name, &baseline)?;
            println!("{}", serde_json::to_string(&retired)?);
            Ok(0)
        }
        ["verify", pid, executable] | ["verify", pid, executable, _] => {
            let Some(pid) = pid.parse::<i32>().ok().filter(|pid| *pid > 1) else {
                return usage();
            };
            let state = args.get(3).copied();
            println!("{}", process::verified(pid, executable, state));
            Ok(0)
        }
        _ => usage(),
    }
}
