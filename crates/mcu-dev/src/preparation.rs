//! Seal and revalidate the evidence consumed by the VM coordinator. Version 2 binds the Bun and
//! Node that ran the package commands. Version 3 binds a native preparation, which ran none.
use crate::{
    preparation_inputs::{self as inputs, Inputs, NativeInputs, digest, file_hash},
    provenance, upgrade_inputs,
};
use anyhow::{Context, Result, bail, ensure};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    env, fs,
    io::{self, Read, Write},
    os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt},
    path::{Path, PathBuf},
};

const CHECKS: [&str; 5] = [
    "check",
    "rust-check",
    "eval-check",
    "build",
    "catalog-check",
];
const APP: &str = "build/macOS Computer Use Worker.app";
const RUST_MANIFEST: &str = "Contents/Resources/rust-build-manifest.json";
const SUPPORT: &str = "e2e-support-manifest.json";
const PROVENANCE: &str = "build-provenance.json";
const RECEIPT: &str = "prepared.json";
const INVALID: &str = "Prepared receipt is invalid or belongs to another checkout";

#[derive(Serialize)]
struct WorkerFile {
    path: PathBuf,
    #[serde(skip_serializing_if = "Option::is_none")]
    sha256: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    link: Option<PathBuf>,
    mode: u32,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Build {
    version: u8,
    source_digest: String,
    support_manifest_sha256: String,
    rust_manifest_sha256: String,
    sdk: String,
    swift: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    bun: Option<String>,
    /// Present only when no JavaScript runtime took part in the preparation.
    #[serde(skip_serializing_if = "Option::is_none")]
    toolchain: Option<&'static str>,
    worker_files: Vec<WorkerFile>,
}
#[derive(Deserialize)]
struct Product {
    path: String,
    sha256: String,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Support {
    runtime: String,
    products: Vec<Product>,
    upgrade_inputs: Option<Value>,
    development_only: Option<bool>,
    bundle_build_id: Option<String>,
}
#[derive(Deserialize, Serialize)]
struct Step {
    name: String,
    exit: i32,
    ms: u64,
    log: PathBuf,
}
#[derive(Serialize, Deserialize)]
struct Evidence {
    #[serde(flatten)]
    step: Step,
    sha256: String,
    /// Version 3 only: the argument lists that were started for this check.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    command: Option<Vec<Vec<String>>>,
}
/// What a receipt binds besides source, outputs and checks: version 2 its tools digest, version 3
/// its typed tools.
#[derive(Serialize, Deserialize, PartialEq)]
#[serde(untagged)]
enum Bound {
    Legacy(Inputs),
    Native(NativeInputs),
}
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Prepared {
    version: u8,
    checkout: PathBuf,
    source_digest: String,
    build_digest: String,
    #[serde(flatten)]
    inputs: Bound,
    checks: Vec<Evidence>,
}
#[derive(Serialize)]
struct Success {
    provenance: Build,
    path: PathBuf,
}
struct Capture {
    value: Build,
    manifest: Vec<u8>,
    support: Vec<u8>,
}

fn physical_directory(p: &Path) -> Result<()> {
    ensure!(
        fs::symlink_metadata(p)?.is_dir(),
        "expected physical directory: {}",
        p.display()
    );
    Ok(())
}
fn walk(root: &Path, dir: &Path, files: &mut Vec<WorkerFile>) -> Result<()> {
    physical_directory(dir)?;
    for p in inputs::entries(dir)? {
        let meta = fs::symlink_metadata(&p)?;
        let path = p.strip_prefix(root)?.to_owned();
        if meta.is_dir() {
            walk(root, &p, files)?;
        } else if meta.is_symlink() {
            files.push(WorkerFile {
                path,
                sha256: None,
                link: Some(fs::read_link(&p)?),
                mode: meta.mode(),
            });
        } else {
            let (sha, mode) = file_hash(&p, false)?;
            files.push(WorkerFile {
                path,
                sha256: Some(sha),
                link: None,
                mode,
            });
        }
    }
    Ok(())
}

// JSON.stringify's key order is part of the v2 digest; keep named struct fields in wire order.
// Without a Bun version the provenance is the native one: version 2, no `bun` field.
fn capture(root: &Path, expected: &str, bun: Option<&str>) -> Result<Capture> {
    let app = root.join(APP);
    physical_directory(&root.join("build"))?;
    physical_directory(&app)?;
    let manifest_path = app.join(RUST_MANIFEST);
    let support_path = root.join("build").join(SUPPORT);
    let manifest = regular_bytes(&manifest_path, None)?;
    let support = regular_bytes(&support_path, None)?;
    let info: Support =
        serde_json::from_slice(&support).context("Missing Rust E2E support identity")?;
    ensure!(info.runtime == "rust", "Missing Rust E2E support identity");
    if info.development_only == Some(true) && info.bundle_build_id.is_some() {
        physical_directory(&root.join("dist"))?;
        ensure!(
            regular_bytes(&root.join("dist/rust-build-manifest.json"), None)? == support,
            "Support manifest copies differ"
        );
    }
    let mut files = Vec::new();
    walk(root, &app, &mut files)?;
    for p in info.products {
        ensure!(
            p.path == "build/rust-telemetry-probe"
                || p.path.strip_prefix("dist/").is_some_and(|s| !s.is_empty()
                    && s.bytes()
                        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')),
            "Unexpected support artifact path"
        );
        let path = root.join(&p.path);
        physical_directory(path.parent().context("missing support directory")?)?;
        let (sha, mode) = file_hash(&path, false)
            .with_context(|| format!("Support artifact is not a regular file: {}", p.path))?;
        ensure!(p.sha256 == sha, "Support artifact drift: {}", p.path);
        files.push(WorkerFile {
            path: p.path.into(),
            sha256: Some(sha),
            link: None,
            mode,
        });
    }
    if info
        .upgrade_inputs
        .as_ref()
        .is_some_and(|v| v["prepared"] == true)
    {
        physical_directory(&root.join("dist"))?;
        for dir in [upgrade_inputs::PREVIOUS, upgrade_inputs::INCOMPLETE] {
            walk(root, &root.join(dir), &mut files)?;
        }
    }
    ensure!(
        fs::read(&manifest_path)? == manifest && fs::read(&support_path)? == support,
        "Build manifests changed during capture"
    );
    ensure!(
        provenance::summary(root)?["digest"] == expected,
        "Source changed during verification/build"
    );
    let value = Build {
        version: if bun.is_some() { 1 } else { 2 },
        source_digest: expected.to_owned(),
        support_manifest_sha256: provenance::sha256(&support),
        rust_manifest_sha256: provenance::sha256(&manifest),
        sdk: inputs::version(root, "xcrun", &["--show-sdk-path"])?,
        swift: inputs::version(root, "xcrun", &["swiftc", "--version"])?,
        bun: bun.map(str::to_owned),
        toolchain: bun.is_none().then_some("native"),
        worker_files: files,
    };
    Ok(Capture {
        manifest,
        support,
        value,
    })
}
fn regular_bytes(path: &Path, limit: Option<u64>) -> Result<Vec<u8>> {
    let mut file = fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NONBLOCK | libc::O_NOFOLLOW)
        .open(path)?;
    let m = file.metadata()?;
    ensure!(
        m.is_file() && limit.is_none_or(|l| m.len() <= l),
        "Invalid prepared receipt: expected a file of at most 64 KiB"
    );
    let mut data = Vec::new();
    Read::by_ref(&mut file)
        .take(limit.map_or(u64::MAX, |n| n + 1))
        .read_to_end(&mut data)?;
    ensure!(
        limit.is_none_or(|l| data.len() as u64 <= l),
        "Invalid prepared receipt: expected a file of at most 64 KiB"
    );
    Ok(data)
}
fn stage(dir: &Path, name: &str, bytes: &[u8]) -> Result<(PathBuf, tempfile::NamedTempFile)> {
    let dest = dir.join(name);
    match fs::symlink_metadata(&dest) {
        Ok(_) => bail!("evidence already exists: {}", dest.display()),
        Err(e) if e.kind() == io::ErrorKind::NotFound => {}
        Err(e) => return Err(e.into()),
    }
    let mode = if name == RECEIPT { 0o600 } else { 0o666 };
    let mut tmp = tempfile::Builder::new()
        .permissions(fs::Permissions::from_mode(mode))
        .tempfile_in(dir)?;
    tmp.write_all(bytes)?;
    Ok((dest, tmp))
}
fn publish(dir: &Path, c: &Capture, receipt: Option<&Prepared>) -> Result<()> {
    physical_directory(dir)?;
    let directory = fs::File::open(dir)?;
    directory
        .try_lock()
        .context("session evidence is being published")?;
    let mut ready = vec![
        stage(dir, "rust-build-manifest.json", &c.manifest)?,
        stage(dir, SUPPORT, &c.support)?,
        stage(dir, PROVENANCE, &serde_json::to_vec_pretty(&c.value)?)?,
    ];
    if let Some(r) = receipt {
        ready.push(stage(dir, RECEIPT, &serde_json::to_vec_pretty(r)?)?);
    }
    ensure!(
        crate::build_process::cancellation().is_none(),
        "preparation cancelled before publication"
    );
    let mut created = Vec::new();
    for (dest, tmp) in ready {
        let meta = tmp.as_file().metadata()?;
        if let Err(e) = tmp.persist_noclobber(&dest) {
            for (p, dev, ino) in created {
                if fs::symlink_metadata(&p).is_ok_and(|m| m.dev() == dev && m.ino() == ino) {
                    fs::remove_file(p)?;
                }
            }
            return Err(e.into());
        }
        created.push((dest, meta.dev(), meta.ino()));
    }
    Ok(())
}
fn seal(root: &Path, dir: &Path, source: &str, bun: Option<&str>, data: &Value) -> Result<Success> {
    let mut steps: Vec<Step> = serde_json::from_value(data["steps"].clone())?;
    // Without Bun only the standard package commands can have been started.
    let commands = match bun {
        Some(_) => None,
        None => Some(
            inputs::standard_commands(root)?
                .context("A native preparation needs the standard package commands")?,
        ),
    };
    let mut checks = Vec::new();
    for (index, name) in CHECKS.into_iter().enumerate() {
        let i = steps
            .iter()
            .position(|s| s.name == name)
            .with_context(|| format!("Cannot prepare without a successful {name}"))?;
        let step = steps.remove(i);
        ensure!(step.exit == 0, "Cannot prepare without a successful {name}");
        let sha256 = file_hash(&step.log, true)?.0;
        checks.push(Evidence {
            step,
            sha256,
            command: commands.as_ref().map(|all| all[index].clone()),
        });
    }
    let before: Bound = serde_json::from_value(data["inputs"].clone())?;
    let c = capture(root, source, bun)?;
    let architecture = data["architecture"]
        .as_str()
        .context("missing coordinator architecture")?;
    let current = match bun {
        Some(bun) => Bound::Legacy(inputs::collect(root, bun, architecture)?),
        None => Bound::Native(inputs::native(root, architecture)?),
    };
    ensure!(
        current == before,
        "Dependencies/toolchain changed during preparation"
    );
    let r = Prepared {
        version: if bun.is_some() { 2 } else { 3 },
        checkout: root.into(),
        source_digest: source.into(),
        build_digest: digest(&c.value)?,
        inputs: current,
        checks,
    };
    publish(dir, &c, Some(&r))?;
    Ok(Success {
        provenance: c.value,
        path: dir.join(RECEIPT),
    })
}
/// Whether reusing the receipt at `path` needs the coordinator's Bun: only a version 2 receipt
/// binds its version. A version 3 receipt, or anything `reuse` will refuse as unreadable,
/// malformed or of an unknown version, needs no JavaScript runtime.
pub(super) fn reuse_needs_bun(path: &Path) -> bool {
    regular_bytes(path, Some(64 * 1024))
        .ok()
        .and_then(|bytes| serde_json::from_slice::<Prepared>(&bytes).ok())
        .is_some_and(|r| r.version == 2 && matches!(r.inputs, Bound::Legacy(_)))
}
fn reuse(
    root: &Path,
    dir: &Path,
    source: &str,
    bun: Option<&str>,
    path: &Path,
    architecture: &str,
) -> Result<Success> {
    let bytes = regular_bytes(path, Some(64 * 1024))?;
    let r: Prepared = serde_json::from_slice(&bytes).context(INVALID)?;
    let native = matches!(r.inputs, Bound::Native(_));
    ensure!(
        r.version == if native { 3 } else { 2 }
            && r.checkout == root
            && r.checks.len() == CHECKS.len(),
        INVALID
    );
    ensure!(
        r.source_digest == source,
        "Source changed since preparation; run vm prepare again"
    );
    // A version 3 receipt must name exactly the commands this checkout's package entries stand for.
    let commands = match native {
        true => Some(inputs::standard_commands(root)?.context(
            "Prepared receipt needs the standard package commands; run vm prepare again",
        )?),
        false => None,
    };
    for (index, (check, name)) in r.checks.iter().zip(CHECKS).enumerate() {
        ensure!(
            check.step.name == name
                && check.step.exit == 0
                && commands
                    .as_ref()
                    .is_none_or(|all| check.command.as_ref() == Some(&all[index]))
                && file_hash(&check.step.log, true).is_ok_and(|(h, _)| h == check.sha256),
            "Prepared {name} evidence is missing or changed"
        );
    }
    let (bun, dependencies) = match &r.inputs {
        // Version 3 names no JavaScript runtime, so a caller's Bun is not part of what it binds.
        Bound::Native(bound) => {
            ensure!(
                inputs::native_tools(root, architecture)? == bound.tools,
                "Toolchain/configuration changed since preparation"
            );
            (None, &bound.dependencies_digest)
        }
        Bound::Legacy(bound) => {
            let bun = bun.context(
                "This version 2 receipt binds the Bun and Node that prepared it, and Bun is not available to verify it; run vm prepare again",
            )?;
            ensure!(
                inputs::tools(root, bun, architecture)? == bound.tools_digest,
                "Toolchain/configuration changed since preparation"
            );
            (Some(bun), &bound.dependencies_digest)
        }
    };
    ensure!(
        inputs::dependencies(root)? == *dependencies,
        "Dependencies changed since preparation; run vm prepare again"
    );
    let c = capture(root, source, bun)
        .context("Build outputs changed since preparation; run vm prepare again")?;
    ensure!(
        digest(&c.value)? == r.build_digest,
        "Build outputs changed since preparation; run vm prepare again"
    );
    publish(dir, &c, None)?;
    Ok(Success {
        provenance: c.value,
        path: path.canonicalize()?,
    })
}
fn last(dir: &Path) -> Result<Value> {
    crate::guest_distribution::leased_session(dir)?;
    let path = dir.join("result.json");
    let raw = regular_bytes(&path, None)?;
    let result: Value = serde_json::from_slice(&raw)?;
    ensure!(
        result["vm"] == "mcu-macos-27"
            && result["action"].as_str().is_some_and(|s| !s.is_empty())
            && matches!(result["outcome"].as_str(), Some("failed" | "passed"))
            && result
                .pointer("/source/digest")
                .and_then(Value::as_str)
                .is_some_and(|d| d.len() == 64 && d.bytes().all(|b| b.is_ascii_hexdigit()))
            && result["suites"]
                .as_array()
                .is_some_and(|s| s.iter().all(Value::is_string)),
        "Invalid VM session result"
    );
    let summary = json!({"vm":result["vm"],"action":result["action"],"outcome":result["outcome"],"sourceDigest":result["source"]["digest"],"suites":result["suites"]});
    let state = env::home_dir()
        .context("missing home directory")?
        .join("Library/Caches/mcu-vm");
    let mut file = tempfile::Builder::new()
        .permissions(fs::Permissions::from_mode(0o666))
        .tempfile_in(&state)?;
    serde_json::to_writer_pretty(
        &mut file,
        &json!({"path":path,"sha256":provenance::sha256(&raw),"summary":summary}),
    )?;
    file.persist(state.join("last-result.json"))?;
    Ok(Value::Null)
}
pub(super) fn run(root: &Path, operation: &str) -> Result<()> {
    crate::build_process::install_signals()?;
    let data: Value = serde_json::from_reader(io::stdin().lock())?;
    let string = |k: &str| {
        data[k]
            .as_str()
            .with_context(|| format!("missing preparation {k}"))
    };
    // A native session sends `toolchain: "native"` and no Bun version. A receipt being reused
    // decides for itself whether it needs one.
    let native = data["toolchain"] == "native";
    let value = match operation {
        "inputs" if native => {
            serde_json::to_string(&inputs::native(root, string("architecture")?)?)?
        }
        "inputs" => serde_json::to_string(&inputs::collect(
            root,
            string("bun")?,
            string("architecture")?,
        )?)?,
        "capture" | "seal" | "reuse" | "last-result" => {
            let dir = Path::new(string("directory")?);
            physical_directory(dir)?;
            let dir = std::path::absolute(dir)?;
            if operation == "last-result" {
                serde_json::to_string(&last(&dir)?)?
            } else {
                let source = string("sourceDigest")?;
                let bun = match operation {
                    "reuse" => data["bun"].as_str(),
                    _ if native => None,
                    _ => Some(string("bun")?),
                };
                match operation {
                    "seal" => serde_json::to_string(&seal(root, &dir, source, bun, &data)?)?,
                    "reuse" => serde_json::to_string(&reuse(
                        root,
                        &dir,
                        source,
                        bun,
                        Path::new(string("path")?),
                        string("architecture")?,
                    )?)?,
                    _ => {
                        let c = capture(root, source, bun)?;
                        publish(&dir, &c, None)?;
                        serde_json::to_string(&c.value)?
                    }
                }
            }
        }
        _ => bail!("unknown preparation operation {operation}"),
    };
    println!("{value}");
    Ok(())
}
