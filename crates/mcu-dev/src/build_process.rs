//! The VM coordinator cancels its immediate child. Relay cancellation to the owned build group.
use anyhow::{Context, Result, ensure};
use std::{
    io,
    os::unix::process::{CommandExt, ExitStatusExt},
    process::Command,
    sync::atomic::{AtomicI32, Ordering::SeqCst},
    thread,
    time::{Duration, Instant},
};

static INTERRUPTED: AtomicI32 = AtomicI32::new(0);
static GROUP: AtomicI32 = AtomicI32::new(0);

extern "C" fn interrupt(signal: i32) {
    let group = GROUP.load(SeqCst);
    // kill and alarm are async-signal-safe. This command owns the signal handlers
    // and creates a distinct process group for each sequential build stage.
    if signal == libc::SIGALRM {
        if group != 0 && INTERRUPTED.load(SeqCst) != 0 {
            unsafe {
                libc::kill(-group, libc::SIGKILL);
            }
        }
    } else {
        INTERRUPTED.store(signal, SeqCst);
        if group != 0 {
            unsafe {
                // The Cargo guard forwards TERM/INT into its separate compiler session.
                // Preserve a caller's HUP exit status while using the guard's shutdown path.
                let forward = if signal == libc::SIGHUP {
                    libc::SIGTERM
                } else {
                    signal
                };
                libc::kill(-group, forward);
                libc::alarm(10);
            }
        }
    }
}

pub fn cancellation() -> Option<i32> {
    let signal = INTERRUPTED.load(SeqCst);
    (signal != 0).then_some(128 + signal)
}

pub fn install_signals() -> Result<()> {
    for signal in [libc::SIGHUP, libc::SIGINT, libc::SIGTERM, libc::SIGALRM] {
        if unsafe { libc::signal(signal, interrupt as *const () as libc::sighandler_t) }
            == libc::SIG_ERR
        {
            return Err(io::Error::last_os_error().into());
        }
    }
    Ok(())
}

pub fn run(command: &mut Command) -> Result<i32> {
    run_bounded(command, None)
}

pub(super) fn run_bounded(
    command: &mut Command,
    limit: Option<(Duration, [&std::fs::File; 2])>,
) -> Result<i32> {
    let signal = INTERRUPTED.load(SeqCst);
    if signal != 0 {
        return Ok(128 + signal);
    }
    let mut child = command
        .process_group(0)
        .spawn()
        .with_context(|| format!("start {}", command.get_program().to_string_lossy()))?;
    let group = child.id() as i32;
    GROUP.store(group, SeqCst);
    let signal = INTERRUPTED.load(SeqCst);
    if signal != 0 {
        interrupt(signal);
    } // Cancellation raced with spawn.
    let mut refused = None;
    let status = if let Some((limit, outputs)) = limit {
        let end = Instant::now() + limit;
        loop {
            match child.try_wait() {
                Ok(Some(s)) => break Ok(s),
                Err(e) => break Err(e),
                Ok(None) => {}
            }
            refused = if Instant::now() >= end {
                Some("timed out")
            } else if outputs
                .iter()
                .any(|f| f.metadata().map_or(true, |m| m.len() > 1024 * 1024))
            {
                Some("exceeded its output limit")
            } else {
                None
            };
            if refused.is_some() {
                unsafe {
                    libc::kill(-group, libc::SIGKILL);
                }
                break child.wait();
            }
            thread::sleep(Duration::from_millis(5));
        }
    } else {
        child.wait()
    };
    let signal = INTERRUPTED.load(SeqCst);
    if signal != 0 {
        // The leader may exit before its compiler finishes handling TERM.
        let deadline = Instant::now() + Duration::from_secs(15);
        while unsafe { libc::kill(-group, 0) } == 0 {
            ensure!(
                Instant::now() < deadline,
                "cancelled build group {group} did not stop"
            );
            thread::sleep(Duration::from_millis(50));
        }
    }
    GROUP.store(0, SeqCst);
    unsafe {
        libc::alarm(0);
    }
    if let Some(reason) = refused {
        anyhow::bail!(
            "{} version probe {reason}",
            command.get_program().to_string_lossy()
        );
    }
    let status = status?;
    Ok(if signal != 0 {
        128 + signal
    } else {
        status
            .code()
            .unwrap_or_else(|| 128 + status.signal().unwrap_or(0))
    })
}
