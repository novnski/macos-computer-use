//! Exercise the real storage accountant while ordinary compiler-like files disappear.
use crate::guest;
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::{
    fs, io,
    path::Path,
    process::Command,
    sync::mpsc::{self, Receiver, TryRecvError},
    thread,
    time::Duration,
};

fn churn(directory: &Path, stop: Receiver<()>, ready: mpsc::Sender<()>) -> Result<u64> {
    let mut files_written = 0;
    while matches!(stop.try_recv(), Err(TryRecvError::Empty)) {
        for n in 0..256 {
            let dir = directory.join(format!("rmeta-{n}"));
            fs::create_dir_all(&dir)?;
            fs::write(dir.join("object"), [b'x'; 1024])?;
            files_written += 1;
            if files_written == 1 {
                ready.send(()).context("accounting observer exited")?;
            }
        }
        for n in 0..256 {
            fs::remove_dir_all(directory.join(format!("rmeta-{n}")))?;
        }
    }
    Ok(files_written)
}

fn collect(project: &Path, samples: &mut Vec<Value>, writer_error: &mut String) -> Result<u64> {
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
    let directory = root.join("target/churn");
    fs::create_dir_all(&directory)?;

    let count = thread::scope(|scope| -> Result<u64> {
        let (finish, stop) = mpsc::channel();
        let (ready, started) = mpsc::channel();
        let owner = scope.spawn(|| churn(&directory, stop, ready));
        let run = (|| -> Result<()> {
            started
                .recv_timeout(Duration::from_secs(10))
                .context("filesystem writer did not start")?;
            for sample in 0..20 {
                let status = Command::new("/usr/bin/timeout")
                    .current_dir(root)
                    .args(["-k", "2", "30", "python3", "scripts/cargo.py", "--status"])
                    .env("MCU_BUILD_CACHE", "0")
                    .output()?;
                let stdout = String::from_utf8_lossy(&status.stdout);
                let stderr = String::from_utf8_lossy(&status.stderr);
                samples.push(json!({"sample":sample,"exit":status.status.code(),"stdout":stdout,"stderr":stderr}));
                ensure!(
                    status.status.success(),
                    "storage status failed at sample {sample}: {stderr}"
                );
                let value: Value = serde_json::from_slice(&status.stdout)?;
                ensure!(
                    value["totalBytes"].as_f64().is_some_and(|n| n >= 0.0),
                    "invalid storage total at sample {sample}"
                );
                ensure!(
                    !owner.is_finished(),
                    "filesystem writer exited during sample {sample}"
                );
            }
            Ok(())
        })();
        drop(finish);
        let writer_result = owner
            .join()
            .unwrap_or_else(|_| Err(io::Error::other("filesystem writer panicked").into()));
        if let Err(error) = &writer_result {
            *writer_error = format!("{error:#}");
        }
        run?;
        writer_result
    });
    workspace
        .close()
        .context("cleaning up accounting workspace")?;
    count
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
        Ok(n) => receipt["churnFilesWritten"] = json!(n),
        Err(e) => receipt["error"] = json!(format!("{e:#}")),
    }
    guest::publish(&artifact, &receipt)?;
    println!(
        "{}",
        json!({"outcome":outcome,"samples":count,"artifact":artifact})
    );
    result.map(|_| ())
}
