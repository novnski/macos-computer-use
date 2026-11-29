//! Host-only staging inputs for the release performance gate. Runtime measurements execute later
//! inside the one existing guest. This verifies the frozen baseline, the candidate's provenance
//! and the evidence receipts, then names what to copy into the guest and the environment the
//! gate reads there. It starts nothing except `codesign --verify`.
//!
//!   mcu-dev performance-stage --guest-root PATH [--include-performance]
//!   mcu-dev performance-stage --cleanup DIRECTORY
use crate::provenance::sha256;
use anyhow::{Context, Result, bail, ensure};
use std::{env, fs, io::Write as _, path::Path};

mod baseline;
mod json;
mod prepared;
use baseline::{Baseline, verify_frozen_baseline};
use json::{Json, member, read_json, text, write_json};
use prepared::verify_prepared;

const USAGE: &str = "usage: mcu-dev performance-stage --guest-root PATH [--include-performance] | --cleanup DIRECTORY";
const WORKER_APP: &str = "build/macOS Computer Use Worker.app";
const WORKER_MAIN: &str = "Contents/MacOS/macos-computer-use-worker";
const STAGE_PREFIX: &str = "mcu-perf-stage-";

fn is_hex(text: &str, length: usize) -> bool {
    text.len() == length && text.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

/// Lexical `path.resolve`: absolute against `base`, with `.` and `..` folded. No link is followed.
fn resolve(base: &str, path: &str) -> String {
    let joined = if path.starts_with('/') {
        path.to_string()
    } else {
        format!("{base}/{path}")
    };
    let mut parts = Vec::new();
    for part in joined.split('/') {
        match part {
            "" | "." => {}
            ".." => {
                parts.pop();
            }
            part => parts.push(part),
        }
    }
    format!("/{}", parts.join("/"))
}

/// A relative path that names nothing above its directory.
fn contained(path: &str) -> bool {
    !path.starts_with('/') && !path.split('/').any(|part| part == "..")
}

struct Digest {
    sha256: String,
    bytes: u64,
}

fn digest(path: &str) -> Result<Digest> {
    let bytes = fs::read(path).with_context(|| format!("read {path}"))?;
    Ok(Digest {
        sha256: sha256(&bytes),
        bytes: bytes.len() as u64,
    })
}

/// The references a receipt row list carries: `(receipt[list] ?? []).map(row => row[field])`.
fn rows<'a>(receipt: &'a Json, list: &str, field: &str) -> Result<Vec<Option<&'a Json>>> {
    match member(receipt, list)? {
        None | Some(Json::Null) => Ok(Vec::new()),
        Some(Json::List(rows)) => rows.iter().map(|row| member(row, field)).collect(),
        Some(_) => bail!("receipt {list} is not a list"),
    }
}

struct Staged {
    copies: Vec<(String, String)>,
    environment: Vec<(String, String)>,
    baseline: Baseline,
    temporary: tempfile::TempDir,
}

fn variable(name: &str) -> Option<String> {
    env::var_os(name).map(|value| value.to_string_lossy().into_owned())
}

fn stage(root: &str, guest_root: &str, include_performance: bool) -> Result<Staged> {
    const PREFIX: &str = "MACOS_COMPUTER_USE";
    let cwd = env::current_dir()?.to_string_lossy().into_owned();
    let root = resolve(&cwd, root);
    let legacy = variable(&format!("{PREFIX}_LEGACY_BASELINE_ROOT"));
    let performance = variable(&format!("{PREFIX}_PERF_BASELINE_ROOT"));
    if let (Some(legacy), Some(performance)) = (&legacy, &performance)
        && !legacy.is_empty()
        && !performance.is_empty()
    {
        ensure!(
            resolve(&cwd, legacy) == resolve(&cwd, performance),
            "Conflicting frozen baseline inputs"
        );
    }
    let baseline = match legacy.or(performance) {
        Some(chosen) => resolve(&cwd, &chosen),
        None => resolve(&root, "build/rust-release-performance/baseline"),
    };
    let verified = verify_frozen_baseline(&baseline)?;
    let pin = variable(&format!("{PREFIX}_LEGACY_BASELINE_MANIFEST_SHA256"));
    ensure!(
        pin.is_none_or(|pin| pin.is_empty() || pin == verified.manifest.sha256),
        "Pinned baseline manifest changed"
    );
    let target = format!("{guest_root}/build/rust-release-performance");
    // Dropped, and so removed, on every error below.
    let temporary = tempfile::Builder::new().prefix(STAGE_PREFIX).tempdir()?;
    let scratch = temporary.path().to_string_lossy().into_owned();
    let mut copies = vec![(format!("{}/", verified.root), format!("{target}/baseline/"))];
    let mut environment = vec![
        (
            format!("{PREFIX}_LEGACY_BASELINE_ROOT"),
            format!("{target}/baseline"),
        ),
        (
            format!("{PREFIX}_LEGACY_BASELINE_MANIFEST_SHA256"),
            verified.manifest.sha256.clone(),
        ),
    ];
    if include_performance {
        let signed = resolve(&root, WORKER_APP);
        let app = match variable(&format!("{PREFIX}_PERF_CANDIDATE_APP")) {
            Some(app) => resolve(&cwd, &app),
            None => signed.clone(),
        };
        ensure!(
            app == signed,
            "Performance candidate must be the workflow's signed app"
        );
        let provenance = match variable(&format!("{PREFIX}_PERF_PROVENANCE")) {
            Some(provenance) => resolve(&cwd, &provenance),
            None => resolve(&root, "build/rust-release-performance/provenance"),
        };
        verify_prepared(&provenance, &app, &verified.manifest.sha256)?;
        copies.push((format!("{provenance}/"), format!("{target}/provenance/")));
        environment.extend([
            (
                format!("{PREFIX}_PERF_BASELINE_ROOT"),
                format!("{target}/baseline"),
            ),
            (
                format!("{PREFIX}_PERF_CANDIDATE_APP"),
                format!("{guest_root}/{WORKER_APP}"),
            ),
            (
                format!("{PREFIX}_PERF_PROVENANCE"),
                format!("{target}/provenance"),
            ),
            (
                format!("{PREFIX}_PERF_BASELINE_NODE"),
                variable(&format!("{PREFIX}_PERF_BASELINE_NODE")).unwrap_or_else(|| "node".into()),
            ),
        ]);
        // The allowance is only carried. Nothing here runs with it.
        if let Some(sudo) = variable(&format!("{PREFIX}_PERF_PROFILER_SUDO")) {
            ensure!(
                sudo == "0" || sudo == "1",
                "{PREFIX}_PERF_PROFILER_SUDO must be 0 or 1"
            );
            environment.push((format!("{PREFIX}_PERF_PROFILER_SUDO"), sudo));
        }
        for kind in ["BUILD", "REGRESSION"] {
            let name = format!("{PREFIX}_PERF_{kind}_RECEIPT");
            // The runtime gate reports missing evidence as blocked.
            let Some(source) = variable(&name).filter(|source| !source.is_empty()) else {
                continue;
            };
            ensure!(source.starts_with('/'), "Receipt paths must be absolute");
            let receipt = read_json(&source)?;
            let references = if kind == "BUILD" {
                let mut references = rows(&receipt, "incremental", "log")?;
                let packaging = member(&receipt, "packaging")?.filter(|p| **p != Json::Null);
                references.extend(
                    packaging
                        .and_then(|packaging| packaging.get("log"))
                        .filter(|log| log.truthy())
                        .map(Some),
                );
                references.extend(rows(&receipt, "releaseBuilds", "log")?);
                references
            } else {
                rows(&receipt, "suites", "artifact")?
            };
            let folder = kind.to_lowercase();
            let local = format!("{scratch}/{folder}");
            fs::create_dir(&local)?;
            let directory = source.trim_end_matches('/');
            let directory = &directory[..directory.rfind('/').unwrap_or(0)];
            for reference in references {
                let path = reference
                    .and_then(|reference| text(reference, "path"))
                    .filter(|path| contained(path))
                    .context("Receipt artifact must stay within its directory")?;
                ensure!(
                    path != "receipt.json",
                    "Receipt artifact collides with staged receipt"
                );
                let input = resolve(directory, path);
                ensure!(
                    reference.and_then(|reference| text(reference, "sha256"))
                        == Some(digest(&input)?.sha256.as_str()),
                    "Receipt artifact changed: {path}"
                );
                let output = resolve(&local, path);
                if let Some(parent) = Path::new(&output).parent() {
                    fs::create_dir_all(parent)?;
                }
                // A repeated reference keeps the first copy. Links are staged as their content.
                if !Path::new(&output).exists() {
                    fs::copy(&input, &output).with_context(|| format!("stage {input}"))?;
                }
            }
            let mut staged = String::new();
            write_json(&receipt, 0, &mut staged);
            staged.push('\n');
            fs::write(format!("{local}/receipt.json"), staged)?;
            copies.push((format!("{local}/"), format!("{target}/evidence/{folder}/")));
            environment.push((name, format!("{target}/evidence/{folder}/receipt.json")));
        }
    }
    Ok(Staged {
        copies,
        environment,
        baseline: verified,
        temporary,
    })
}

/// Removes a staging directory this command created, and nothing else.
fn cleanup(directory: &Path) -> Result<()> {
    let named = directory
        .file_name()
        .is_some_and(|name| name.to_string_lossy().starts_with(STAGE_PREFIX));
    let parent = directory
        .parent()
        .and_then(|parent| parent.canonicalize().ok());
    ensure!(
        named && parent.is_some() && parent == env::temp_dir().canonicalize().ok(),
        "{} is not a performance staging directory",
        directory.display()
    );
    match fs::symlink_metadata(directory) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Ok(metadata) if metadata.is_dir() => Ok(fs::remove_dir_all(directory)?),
        _ => bail!(
            "{} is not a performance staging directory",
            directory.display()
        ),
    }
}

fn pairs(members: &[(&str, Json)]) -> Json {
    Json::Object(
        members
            .iter()
            .map(|(key, value)| (key.to_string(), value.clone()))
            .collect(),
    )
}

fn digest_json(digest: &Digest) -> Json {
    pairs(&[
        ("sha256", Json::Text(digest.sha256.clone())),
        ("bytes", Json::Number(digest.bytes as f64)),
    ])
}

/// Prints the staging plan and leaves its directory for the caller, who removes it with
/// `--cleanup` once the copies are made.
pub fn run(root: &Path, args: &[String]) -> Result<()> {
    let (guest_root, include_performance) = match args {
        [flag, directory] if flag == "--cleanup" => return cleanup(Path::new(directory)),
        [flag, guest_root] if flag == "--guest-root" => (guest_root, false),
        [flag, guest_root, include]
            if flag == "--guest-root" && include == "--include-performance" =>
        {
            (guest_root, true)
        }
        _ => bail!(USAGE),
    };
    let staged = stage(&root.to_string_lossy(), guest_root, include_performance)?;
    let string = |text: &str| Json::Text(text.to_string());
    let report = pairs(&[
        (
            "copies",
            Json::List(
                staged
                    .copies
                    .iter()
                    .map(|(from, to)| pairs(&[("from", string(from)), ("to", string(to))]))
                    .collect(),
            ),
        ),
        (
            "environment",
            Json::Object(
                staged
                    .environment
                    .iter()
                    .map(|(name, value)| (name.clone(), string(value)))
                    .collect(),
            ),
        ),
        (
            "baseline",
            pairs(&[
                ("manifest", staged.baseline.document.clone()),
                ("manifestDigest", digest_json(&staged.baseline.manifest)),
                ("app", string(&staged.baseline.app)),
                ("main", digest_json(&staged.baseline.main)),
                ("inventorySha256", string(&staged.baseline.inventory_sha256)),
                ("root", string(&staged.baseline.root)),
            ]),
        ),
        (
            "temporary",
            string(&staged.temporary.path().to_string_lossy()),
        ),
    ]);
    let mut out = String::new();
    write_json(&report, 0, &mut out);
    writeln!(std::io::stdout(), "{out}")?;
    let _ = staged.temporary.keep();
    Ok(())
}
