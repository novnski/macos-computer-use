//! Stderr that has a reader which never reads. A child-process pipe is not enough, because a
//! runtime may drain it; an owner-only FIFO held open here has a reader, is never consumed, and
//! fills deterministically.
use super::{
    process::exited,
    trace::{Receipt, terminal_path, text},
};
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use std::{
    fs,
    io::{self, Read},
    os::unix::process::ExitStatusExt,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    thread,
    time::{Duration, Instant},
};

pub(super) struct Unread {
    path: PathBuf,
    read: Option<fs::File>,
    write: Option<fs::File>,
    drain: Option<thread::JoinHandle<io::Result<u64>>>,
}
impl Unread {
    pub fn create(path: PathBuf) -> Result<Self> {
        let made = Command::new("/usr/bin/mkfifo")
            .args(["-m", "600"])
            .arg(&path)
            .status()?;
        ensure!(made.success(), "mkfifo {}: {made}", path.display());
        // The read/write keeper lets both real ends open without blocking, then goes away.
        let keeper = fs::OpenOptions::new().read(true).write(true).open(&path)?;
        let read = fs::File::open(&path)?;
        let write = fs::OpenOptions::new().write(true).open(&path)?;
        drop(keeper);
        Ok(Self {
            path,
            read: Some(read),
            write: Some(write),
            drain: None,
        })
    }

    /// The write end for one child. The command that receives it must be dropped once the
    /// child is running, or this process stays a writer and the FIFO never reaches its end.
    pub fn writer(&mut self) -> Result<Stdio> {
        Ok(Stdio::from(
            self.write
                .take()
                .context("the FIFO writer was already given away")?,
        ))
    }

    /// Start consuming. Until this is called nothing the child wrote has been read.
    pub fn drain(&mut self) {
        if let Some(mut read) = self.read.take() {
            self.drain = Some(thread::spawn(move || io::copy(&mut read, &mut io::sink())));
        }
    }

    /// Release both ends and remove the FIFO. A started drain must reach the end within `limit`,
    /// which it does as soon as no writer remains.
    pub fn close(mut self, limit: Duration) -> Result<()> {
        self.write = None;
        self.read = None;
        if let Some(drain) = self.drain.take() {
            let end = Instant::now() + limit;
            while !drain.is_finished() {
                ensure!(
                    Instant::now() < end,
                    "{} still has a writer",
                    self.path.display()
                );
                thread::sleep(Duration::from_millis(5));
            }
            drain
                .join()
                .ok()
                .context("the FIFO reader stopped unexpectedly")??;
        }
        fs::remove_file(&self.path)?;
        Ok(())
    }
}

/// The exit code and the name of a terminating signal, the two members the original reported.
fn exit_fields(status: std::process::ExitStatus) -> (Value, Value) {
    const NAMES: [&str; 32] = [
        "",
        "SIGHUP",
        "SIGINT",
        "SIGQUIT",
        "SIGILL",
        "SIGTRAP",
        "SIGABRT",
        "SIGEMT",
        "SIGFPE",
        "SIGKILL",
        "SIGBUS",
        "SIGSEGV",
        "SIGSYS",
        "SIGPIPE",
        "SIGALRM",
        "SIGTERM",
        "SIGURG",
        "SIGSTOP",
        "SIGTSTP",
        "SIGCONT",
        "SIGCHLD",
        "SIGTTIN",
        "SIGTTOU",
        "SIGIO",
        "SIGXCPU",
        "SIGXFSZ",
        "SIGVTALRM",
        "SIGPROF",
        "SIGWINCH",
        "SIGINFO",
        "SIGUSR1",
        "SIGUSR2",
    ];
    let signal = status.signal().map(|number| {
        usize::try_from(number)
            .ok()
            .and_then(|index| NAMES.get(index))
            .filter(|name| !name.is_empty())
            .map_or_else(|| format!("SIG{number}"), |name| (*name).to_owned())
    });
    (json!(status.code()), json!(signal))
}

/// Terminal output must not wait on the writer's stderr lock, on a clean exit or in a panic.
pub(super) fn terminal_records(
    directory: &Path,
    probe: &dyn Fn(&Path) -> Command,
    sentinel: &str,
) -> Result<Vec<Value>> {
    let mut results = Vec::new();
    for mode in ["terminal-backpressure", "panic-backpressure"] {
        let file = directory.join(format!("{mode}.jsonl"));
        let mut blocked = Unread::create(directory.join(format!("{mode}-stderr.pipe")))?;
        let started = Instant::now();
        let mut command = probe(&file);
        command
            .arg(mode)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(blocked.writer()?);
        let mut child = command.spawn()?;
        drop(command);
        let mut stdout = child.stdout.take().context("missing probe stdout")?;
        let output = thread::spawn(move || {
            let mut text = String::new();
            let _ = stdout.read_to_string(&mut text);
            text
        });
        let status = exited(&mut child, Duration::from_secs(5))?;
        if status.is_none() {
            child.kill()?;
            child.wait()?;
        }
        blocked.close(Duration::from_secs(1))?;
        let Some(status) = status else {
            bail!("{mode} blocked on unread stderr");
        };
        let output = output.join().ok().context("probe stdout reader failed")?;
        ensure!(
            !output.is_empty(),
            "{mode} exited before its readiness receipt"
        );
        let ready: Receipt = serde_json::from_str(&output)?;
        ensure!(ready.ready == Some(true), "{mode} did not report readiness");
        let clean = mode == "terminal-backpressure";
        ensure!(
            (status.code() == Some(0)) == clean,
            "{mode} exit status {status}"
        );
        let source = text(&terminal_path(&file))?;
        let records: Vec<super::trace::Event> = source
            .trim()
            .split('\n')
            .filter(|line| !line.is_empty())
            .map(serde_json::from_str)
            .collect::<serde_json::Result<_>>()?;
        ensure!(
            records.len() == 1,
            "{mode} wrote {} terminal records",
            records.len()
        );
        ensure!(
            records[0].reason.as_deref() == Some(if clean { "clean" } else { "panic" }),
            "{mode} terminal reason {:?}",
            records[0].reason
        );
        ensure!(
            !source.contains(sentinel),
            "{mode} terminal log holds the private text"
        );
        let (code, signal) = exit_fields(status);
        results.push(json!({"mode":mode,"code":code,"signal":signal,
            "elapsedMs":started.elapsed().as_millis() as u64}));
    }
    // A child that exits before anything is drained must leave a FIFO that closes at once.
    let mut cleanup = Unread::create(directory.join("exited-before-drain-stderr.pipe"))?;
    let mut command = Command::new("/usr/bin/true");
    command
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(cleanup.writer()?);
    let mut child = command.spawn()?;
    drop(command);
    let started = Instant::now();
    let status = child.wait()?;
    cleanup.drain();
    cleanup
        .close(Duration::from_secs(1))
        .context("exited-before-drain FIFO cleanup blocked")?;
    ensure!(status.code() == Some(0), "/usr/bin/true exited {status}");
    let (code, signal) = exit_fields(status);
    results.push(
        json!({"mode":"exited-before-drain","code":code,"signal":signal,
        "elapsedMs":started.elapsed().as_millis() as u64}),
    );
    Ok(results)
}
