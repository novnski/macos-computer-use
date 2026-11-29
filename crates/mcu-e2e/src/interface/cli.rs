//! Process helpers for the bundled `mcu`. Nothing here stages a worker, grants a permission or
//! selects a private engine.
use anyhow::{Context, Result, bail, ensure};
use serde_json::Value;
use std::{
    fs,
    io::Read,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    thread,
    time::{Duration, Instant},
};

const DEADLINE: Duration = Duration::from_secs(60);
/// Names the frozen worker helper exported. A caller may carry them; no child receives one.
pub(super) const WITHHELD: &[&str] = &[
    "MACOS_COMPUTER_USE_E2E_TEST_GRANTS",
    "MACOS_COMPUTER_USE_PRIVATE_ENGINE",
    "MACOS_COMPUTER_USE_PRIVATE_ENGINE_MODE",
    "MACOS_COMPUTER_USE_MIGRATION_SETTINGS_DOMAIN",
    "MACOS_COMPUTER_USE_ACTIVITY_DIR",
    "MACOS_COMPUTER_USE_TOOL_PROFILE",
];

pub(super) struct Output {
    pub code: Option<i32>,
    pub stdout: String,
    pub stderr: String,
}

/// Run to completion under the deadline with both streams captured.
pub(super) fn capture(command: &mut Command) -> Result<Output> {
    let program = command.get_program().to_string_lossy().into_owned();
    let mut child = command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .with_context(|| format!("start {program}"))?;
    let mut out = child.stdout.take().context("stdout pipe")?;
    let mut err = child.stderr.take().context("stderr pipe")?;
    let read_out = thread::spawn(move || {
        let mut text = String::new();
        let _ = out.read_to_string(&mut text);
        text
    });
    let read_err = thread::spawn(move || {
        let mut text = String::new();
        let _ = err.read_to_string(&mut text);
        text
    });
    let end = Instant::now() + DEADLINE;
    let status = loop {
        if let Some(status) = child.try_wait()? {
            break status;
        }
        if Instant::now() >= end {
            let _ = child.kill();
            let _ = child.wait();
            bail!("{program} exceeded {} s", DEADLINE.as_secs());
        }
        thread::sleep(Duration::from_millis(20));
    };
    Ok(Output {
        code: status.code(),
        stdout: read_out.join().unwrap_or_default(),
        stderr: read_err.join().unwrap_or_default(),
    })
}

/// SHA-256 through the system tool; this crate carries no digest dependency.
fn sha256(path: &Path) -> Result<String> {
    let out = capture(
        Command::new("/usr/bin/shasum")
            .args(["-a", "256"])
            .arg(path),
    )?;
    ensure!(
        out.code == Some(0),
        "shasum {}: {}",
        path.display(),
        out.stderr.trim()
    );
    let hex = out.stdout.split_whitespace().next().unwrap_or_default();
    ensure!(
        hex.len() == 64 && hex.bytes().all(|b| b.is_ascii_hexdigit()),
        "unreadable digest for {}",
        path.display()
    );
    Ok(hex.to_owned())
}

/// The bundle's `mcu` and its digest, accepted only when the bytes equal the bundle's own build
/// receipt. A stale or replaced launcher cannot stand in for the candidate.
pub(super) fn launcher(app: &Path) -> Result<(PathBuf, String)> {
    let path = app.join("Contents/Resources/rust-build-manifest.json");
    let manifest: Value = serde_json::from_slice(
        &fs::read(&path).with_context(|| format!("missing {}", path.display()))?,
    )?;
    ensure!(
        manifest["runtime"] == "rust"
            && manifest["buildId"]
                .as_str()
                .is_some_and(|id| !id.is_empty()),
        "invalid Rust product manifest {}",
        path.display()
    );
    let mcu = app.join("Contents/MacOS/mcu");
    let receipt = manifest["products"]
        .as_array()
        .and_then(|rows| rows.iter().find(|row| row["path"] == "Contents/MacOS/mcu"))
        .and_then(|row| row["sha256"].as_str())
        .with_context(|| format!("{} has no SHA-256 receipt", mcu.display()))?;
    let actual = sha256(&mcu)?;
    ensure!(
        actual == receipt,
        "{} differs from its build receipt",
        mcu.display()
    );
    Ok((mcu, actual))
}

/// `adhoc`, `certificate` or `unreadable`, from `codesign -dv`. Nothing is signed or changed,
/// and a bundle that cannot be described is recorded as such instead of failing the caller.
pub(super) fn signature_kind(app: &Path) -> &'static str {
    let Ok(described) = capture(
        Command::new("/usr/bin/codesign")
            .args(["-d", "--verbose=2"])
            .arg(app),
    ) else {
        return "unreadable";
    };
    let text = format!("{}{}", described.stdout, described.stderr);
    let adhoc = text.lines().any(|line| line.trim() == "Signature=adhoc");
    let certificate = text.lines().any(|line| line.starts_with("Authority="));
    match (described.code == Some(0), adhoc, certificate) {
        (true, true, false) => "adhoc",
        (true, false, true) => "certificate",
        _ => "unreadable",
    }
}
