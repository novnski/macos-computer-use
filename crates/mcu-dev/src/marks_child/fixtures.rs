//! Baseline and retirement of fixtures a stopped marks child left outside its process group.
//! Only a new process named by this run's new receipt, running that receipt's exact
//! executable and state path, is ever signalled.
use super::process;
use anyhow::{Context, Result, bail, ensure};
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{collections::HashSet, fs, io, thread, time::Duration};

/// Receipt inside the run directory, and the fixture executable under `build/` it names.
const FIXTURES: [(&str, &str); 5] = [
    (
        "board.json",
        "macOS Computer Use Marks Fixture.app/Contents/MacOS/marks-fixture",
    ),
    (
        "popup.json",
        "macOS Computer Use Marks Popup.app/Contents/MacOS/marks-fixture",
    ),
    (
        "cover.json",
        "macOS Computer Use Marks Popup.app/Contents/MacOS/marks-fixture",
    ),
    (
        "electron.json",
        "macOS Computer Use Electron Fixture.app/Contents/MacOS/Electron",
    ),
    (
        "appkit/fixture-state.json",
        "macOS Computer Use Fixture.app/Contents/MacOS/macos-computer-use-fixture",
    ),
];
const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;

#[derive(Serialize, Deserialize)]
pub(super) struct Baseline {
    directory: String,
    entries: Vec<String>,
    pids: Vec<i32>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct Owned {
    pid: i32,
    executable: String,
    state_path: String,
}

#[derive(Serialize)]
pub(super) struct Retired {
    owned: Vec<Owned>,
    remaining: Vec<Owned>,
}

fn entries(directory: &str) -> Result<Vec<String>> {
    let listing = match fs::read_dir(directory) {
        Ok(listing) => listing,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(error).with_context(|| format!("listing {directory}")),
    };
    let mut names = Vec::new();
    for entry in listing {
        names.push(entry?.file_name().to_string_lossy().into_owned());
    }
    names.sort_unstable();
    Ok(names)
}

/// What existed before the child started: artifact entries and every process.
pub(super) fn snapshot(root: &str) -> Result<Baseline> {
    let directory = format!("{root}/artifacts");
    Ok(Baseline {
        entries: entries(&directory)?,
        pids: process::pids().context("reading the process table")?,
        directory,
    })
}

/// A receipt's `pid`, when it is a safe integer above 1 that can name a process.
fn receipt_pid(path: &str) -> Result<Option<i32>> {
    let payload = match fs::read(path) {
        Ok(payload) => payload,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error).with_context(|| format!("reading {path}")),
    };
    if payload.is_empty() {
        return Ok(None);
    }
    let receipt: Value = serde_json::from_str(&String::from_utf8_lossy(&payload))
        .with_context(|| format!("parsing {path}"))?;
    ensure!(!receipt.is_null(), "parsing {path}: receipt is null");
    Ok(receipt
        .get("pid")
        .and_then(Value::as_f64)
        .filter(|pid| pid.fract() == 0.0 && *pid > 1.0 && *pid <= MAX_SAFE_INTEGER)
        .filter(|pid| *pid <= f64::from(i32::MAX))
        .map(|pid| pid as i32))
}

pub(super) fn retire(root: &str, name: &str, baseline: &Baseline) -> Result<Retired> {
    let pattern = match name {
        "marks-electron" => "^marks-electron-[0-9]+$",
        "marks" => "^marks-[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9-]+Z$",
        _ => bail!("{name} is not a marks suite"),
    };
    let pattern = Regex::new(pattern)?;
    ensure!(
        baseline.directory == format!("{root}/artifacts"),
        "the baseline belongs to {}",
        baseline.directory
    );
    let before: HashSet<&str> = baseline.entries.iter().map(String::as_str).collect();
    let existing: HashSet<i32> = baseline.pids.iter().copied().collect();
    let runs: Vec<String> = entries(&baseline.directory)?
        .into_iter()
        .filter(|entry| !before.contains(entry.as_str()) && pattern.is_match(entry))
        .collect();
    ensure!(
        runs.len() <= 1,
        "one bounded marks child must own at most one new artifact directory"
    );
    let own = [std::process::id() as i32, unsafe { libc::getppid() }];
    let mut owned = Vec::new();
    for run in &runs {
        for (state, relative) in FIXTURES {
            let state_path = format!("{}/{run}/{state}", baseline.directory);
            let executable = format!("{root}/build/{relative}");
            if let Some(pid) = receipt_pid(&state_path)?
                && !existing.contains(&pid)
                && !own.contains(&pid)
                && process::verified(pid, &executable, Some(&state_path))
            {
                owned.push(Owned {
                    pid,
                    executable,
                    state_path,
                });
            }
        }
    }
    let live =
        |item: &&Owned| process::verified(item.pid, &item.executable, Some(&item.state_path));
    // Identity is read again immediately before each signal.
    let signal = |value: i32| {
        for item in owned.iter().filter(live) {
            unsafe { libc::kill(item.pid, value) };
        }
    };
    if !owned.is_empty() {
        signal(libc::SIGTERM);
        thread::sleep(Duration::from_millis(300));
        signal(libc::SIGKILL);
        thread::sleep(Duration::from_millis(100));
    }
    let remaining = owned.iter().filter(live).cloned().collect();
    Ok(Retired { owned, remaining })
}
