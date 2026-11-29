//! Exercise the real storage accountant while ordinary compiler-like files disappear.
use crate::guest;
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use std::{
    env, fs,
    io::{self, Read, Seek, Write},
    os::fd::OwnedFd,
    os::unix::{net::UnixStream, process::ExitStatusExt},
    path::Path,
    process::{Child, Command, ExitStatus, Stdio},
    thread,
    time::{Duration, Instant},
};

/// The parent supplies a nonblocking socket on stdin and closes it on exit.
pub fn writer() -> Result<()> {
    guest::require_vm("build-accounting writer")?;
    let directory = tempfile::Builder::new().prefix("churn-").tempdir_in(".")?;
    let mut parent = io::stdin().lock();
    loop {
        match parent.read(&mut [0]) {
            Err(e) if e.kind() == io::ErrorKind::WouldBlock => {}
            Ok(0) => return Ok(()),
            Ok(_) => bail!("unexpected writer input"),
            Err(e) => return Err(e.into()),
        }
        for n in 0..256 {
            let dir = directory.path().join(format!("rmeta-{n}"));
            fs::create_dir(&dir)?;
            fs::write(dir.join("object"), [b'x'; 1024])?;
        }
        // One byte counts a full batch of 256 real writes.
        io::stdout().write_all(b".")?;
        io::stdout().flush()?;
        for n in 0..256 {
            fs::remove_dir_all(directory.path().join(format!("rmeta-{n}")))?;
        }
    }
}

fn wait(child: &mut Child, seconds: u64) -> Result<Option<ExitStatus>> {
    let deadline = Instant::now() + Duration::from_secs(seconds);
    loop {
        if let Some(status) = child.try_wait()? {
            return Ok(Some(status));
        }
        if Instant::now() >= deadline {
            return Ok(None);
        }
        thread::sleep(Duration::from_millis(10));
    }
}

fn stop(child: &mut Child) -> Result<()> {
    if child.try_wait()?.is_none() {
        child.kill()?;
        wait(child, 10)?.context("child did not stop within 10 seconds")?;
    }
    Ok(())
}

fn output(mut file: fs::File) -> Result<String> {
    file.rewind()?;
    let mut bytes = Vec::new();
    file.read_to_end(&mut bytes)?;
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

fn sample(root: &Path, records: &mut Vec<Value>) -> Result<()> {
    let index = records.len();
    let stdout = tempfile::tempfile()?;
    let stderr = tempfile::tempfile()?;
    let mut child = Command::new("python3")
        .current_dir(root)
        .args(["scripts/cargo.py", "--status"])
        .env("MCU_BUILD_CACHE", "0")
        .stdout(stdout.try_clone()?)
        .stderr(stderr.try_clone()?)
        .spawn()?;
    let result = wait(&mut child, 30);
    stop(&mut child)?;
    let status = result?.with_context(|| format!("storage status timed out at sample {index}"))?;
    let stdout = output(stdout)?;
    let stderr = output(stderr)?;
    let exit = status.code().or_else(|| status.signal().map(|s| -s));
    records.push(json!({"sample":index,"exit":exit,"stdout":stdout,"stderr":stderr}));
    ensure!(
        status.success(),
        "storage status failed at sample {index}: {stderr}"
    );
    let value: Value = serde_json::from_str(&stdout)?;
    ensure!(
        value["totalBytes"].as_f64().is_some_and(|n| n >= 0.0),
        "invalid storage total at sample {index}"
    );
    Ok(())
}

fn collect(project: &Path, records: &mut Vec<Value>, writer_error: &mut String) -> Result<u64> {
    let workspace = tempfile::Builder::new()
        .prefix("mcu-accounting-")
        .tempdir()?;
    let root = workspace.path();
    fs::create_dir(root.join("scripts"))?;
    fs::copy(
        project.join("scripts/cargo.py"),
        root.join("scripts/cargo.py"),
    )?;
    let init = Command::new("git")
        .args(["init", "-q"])
        .arg(root)
        .output()?;
    ensure!(
        init.status.success(),
        "git init: {}",
        String::from_utf8_lossy(&init.stderr)
    );
    fs::create_dir(root.join("target"))?;
    let progress = tempfile::tempfile()?;
    let errors = tempfile::tempfile()?;
    let (parent, stdin) = UnixStream::pair()?;
    stdin.set_nonblocking(true)?;
    let mut writer = Command::new(env::current_exe()?)
        .arg("__build-accounting-writer")
        .current_dir(root.join("target"))
        .stdin(Stdio::from(OwnedFd::from(stdin)))
        .stdout(progress.try_clone()?)
        .stderr(errors.try_clone()?)
        .spawn()?;
    let run = (|| -> Result<()> {
        let deadline = Instant::now() + Duration::from_secs(10);
        while progress.metadata()?.len() == 0 {
            ensure!(
                writer.try_wait()?.is_none(),
                "filesystem writer failed to start"
            );
            ensure!(
                Instant::now() < deadline,
                "filesystem writer did not start in time"
            );
            thread::sleep(Duration::from_millis(10));
        }
        for _ in 0..20 {
            sample(root, records)?;
            ensure!(
                writer.try_wait()?.is_none(),
                "filesystem writer exited during sampling"
            );
        }
        Ok(())
    })();
    drop(parent);
    stop(&mut writer)?;
    *writer_error = output(errors)?;
    workspace
        .close()
        .context("cleaning up accounting workspace")?;
    run?;
    Ok(progress.metadata()?.len() * 256)
}

pub fn run(root: &Path) -> Result<()> {
    guest::require_vm("build-accounting")?;
    let artifact = root.join("artifacts/build-accounting");
    fs::create_dir_all(&artifact)?;
    let mut samples = Vec::new();
    let mut writer_error = String::new();
    let result = collect(root, &mut samples, &mut writer_error);
    let outcome = if result.is_ok() { "passed" } else { "failed" };
    let count = samples.len();
    let mut receipt = json!({"outcome":outcome,"samples":samples,"churnStderr":writer_error});
    match &result {
        Ok(n) => receipt["confirmedChurnWrites"] = json!(n),
        Err(e) => receipt["error"] = json!(format!("{e:#}")),
    }
    guest::publish(&artifact, &receipt)?;
    println!(
        "{}",
        json!({"outcome":outcome,"samples":count,"artifact":artifact})
    );
    result.map(|_| ())
}
