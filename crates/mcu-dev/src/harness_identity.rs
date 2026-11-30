//! `harness-identity`: the signed candidate and development alias identity that the VM-only Rust
//! harnesses record, formerly `verifiedHarnessBuild` and `harnessFileDigest` in
//! e2e/rust-build-identity.ts. It only reads and verifies: the bundle manifest, the support
//! manifest, file digests, Info.plist and the bundle signature. It starts no product.
//!
//!   {"operation":"digest","path":P}             -> sha256 hex of the regular file P
//!   {"operation":"build","root":R,"worker":W}   -> the verified identity as JSON text, keys in the
//!                                                  original order; W must be the canonical
//!                                                  <app>.app/Contents/MacOS/macos-computer-use-worker
//!                                                  that the caller's `appBinary(R)` resolved
use super::provenance::sha256;
use anyhow::{Context, Result, bail, ensure};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json, value::RawValue};
use std::{
    collections::HashSet,
    fs,
    io::Read,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    thread,
    time::{Duration, Instant},
};

pub(super) fn run(input: Value) -> Result<Value> {
    let text = |key: &str| {
        input[key]
            .as_str()
            .with_context(|| format!("harness-identity needs {key}"))
    };
    match input["operation"].as_str() {
        Some("digest") => Ok(json!(digest(Path::new(text("path")?))?)),
        Some("build") => build(Path::new(text("root")?), Path::new(text("worker")?)),
        _ => bail!("harness-identity needs operation digest or build"),
    }
}

/// The file's metadata if it is a regular file and not a link.
fn regular(path: &Path) -> Result<fs::Metadata> {
    let metadata = fs::symlink_metadata(path);
    match metadata {
        Ok(m) if m.is_file() => Ok(m),
        _ => bail!("Expected a regular file: {}", path.display()),
    }
}
fn digest(path: &Path) -> Result<String> {
    regular(path)?;
    Ok(sha256(&fs::read(path)?))
}
fn hex(text: &str, lengths: std::ops::RangeInclusive<usize>) -> bool {
    lengths.contains(&text.len()) && text.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}
/// A short system tool, bounded at the original's 30 seconds. Returns its stdout.
fn tool(program: &str, args: &[&str], what: &str) -> Result<String> {
    let mut child = Command::new(program)
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .with_context(|| format!("start {program}"))?;
    let deadline = Instant::now() + Duration::from_secs(30);
    let status = loop {
        if let Some(status) = child.try_wait()? {
            break status;
        }
        if Instant::now() >= deadline {
            let _ = child.kill();
        }
        thread::sleep(Duration::from_millis(20));
    };
    let (mut out, mut err) = (String::new(), String::new());
    child
        .stdout
        .take()
        .context("no stdout")?
        .read_to_string(&mut out)?;
    child
        .stderr
        .take()
        .context("no stderr")?
        .read_to_string(&mut err)?;
    ensure!(status.success(), "{what} failed: {}", err.trim());
    Ok(out)
}
/// `rustBuildManifest(app)` in scripts/product-entrypoints.ts.
fn bundle_manifest(app: &Path) -> Result<Value> {
    let path = app.join("Contents/Resources/rust-build-manifest.json");
    ensure!(
        path.exists(),
        "Rust acceptance requires a signed Rust bundle: missing {}",
        path.display()
    );
    let manifest: Value = serde_json::from_slice(&fs::read(&path)?)?;
    let truthy = match &manifest["buildId"] {
        Value::String(s) => !s.is_empty(),
        Value::Null | Value::Bool(false) => false,
        Value::Number(n) => n.as_f64().is_some_and(|n| n != 0.0),
        _ => true,
    };
    ensure!(
        manifest["runtime"] == "rust" && truthy && manifest["products"].is_array(),
        "Invalid Rust product manifest {}",
        path.display()
    );
    Ok(manifest)
}
const WORKER: &str = "macos-computer-use-worker";
/// `productExecutable(root, name, {APP_PATH: app})`: the product the bundle manifest lists, checked
/// against its receipt. A worker sealed by the bundle is checked through the bundle signature.
fn product_executable(app: &Path, name: &str) -> Result<PathBuf> {
    let manifest = bundle_manifest(app)?;
    let relative = format!("Contents/MacOS/{name}");
    let binary = app.join(&relative);
    let mut listed = manifest["products"].as_array().into_iter().flatten();
    let product = match listed.find(|p| p["path"] == relative.as_str()) {
        Some(product) if binary.exists() => product.clone(),
        _ => bail!("Rust product {name} is missing from {}", app.display()),
    };
    if name == WORKER && product["sealedByBundle"] == true && product.get("sha256").is_none() {
        let app_text = app.to_str().context("non-UTF-8 app path")?;
        tool(
            "/usr/bin/codesign",
            &["--verify", "--deep", "--strict", app_text],
            "codesign --verify",
        )?;
        return Ok(binary);
    }
    let receipt = product["sha256"].as_str().filter(|sum| hex(sum, 64..=64));
    let receipt = receipt.with_context(|| {
        format!(
            "Rust helper {} has no exact SHA256 receipt",
            binary.display()
        )
    })?;
    ensure!(
        sha256(&fs::read(&binary)?) == receipt,
        "Rust product {} differs from its build receipt",
        binary.display()
    );
    Ok(binary)
}
fn paths(products: &Value) -> Result<Vec<&str>> {
    let list = products.as_array().context("products are not a list")?;
    list.iter()
        .map(|product| {
            product["path"]
                .as_str()
                .context("a product path is not a string")
        })
        .collect()
}

/// The identity in the original key order. `source` is the manifest's own object, untouched.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Identity<'a> {
    worker: &'a Path,
    server_alias: &'a Path,
    build_id: &'a str,
    source: &'a RawValue,
    source_scope: &'static str,
    bundle_manifest_sha256: String,
    support_manifest_sha256: String,
    worker_sha256: String,
    server_sha256: &'a str,
}
#[derive(Deserialize)]
struct RawSource<'a> {
    #[serde(borrow)]
    source: &'a RawValue,
}

fn build(root: &Path, worker: &Path) -> Result<Value> {
    // Only the canonical main of an app bundle, as `appBinary` selects it (an override included).
    let app = worker
        .parent()
        .filter(|macos| macos.file_name().is_some_and(|n| n == "MacOS"))
        .and_then(Path::parent)
        .filter(|contents| contents.file_name().is_some_and(|n| n == "Contents"))
        .and_then(Path::parent)
        .filter(|app| app.extension().is_some_and(|e| e == "app"))
        .filter(|_| worker.file_name().is_some_and(|n| n == WORKER));
    let app = app.with_context(|| {
        format!(
            "harness-identity needs the canonical <app>.app/Contents/MacOS/{WORKER}; got {}",
            worker.display()
        )
    })?;
    regular(worker)?;
    let manifest_path = app.join("Contents/Resources/rust-build-manifest.json");
    let support_path = root.join("dist/rust-build-manifest.json");
    let alias = root.join("dist/mcu-server");
    regular(&manifest_path)?;
    regular(&support_path)?;
    let alias_size = regular(&alias)?.len();
    let manifest_bytes = fs::read(&manifest_path)?;
    let support_bytes = fs::read(&support_path)?;
    let manifest = bundle_manifest(app)?;
    // The worker's own receipt, as `appBinary` checks it, before its digest is reported.
    product_executable(app, WORKER)?;
    let support: Value = serde_json::from_slice(&support_bytes)?;

    let build_id = manifest["buildId"].as_str().unwrap_or_default();
    let source = &manifest["source"];
    let (commit, diff) = (
        source["commit"].as_str().unwrap_or_default(),
        source["diff"].as_str().unwrap_or_default(),
    );
    ensure!(
        manifest["version"] == 1,
        "the bundle manifest version is not 1"
    );
    ensure!(
        hex(build_id, 16..=16),
        "the bundle build ID is not 16 hex digits"
    );
    ensure!(source.is_object(), "the bundle manifest has no source");
    ensure!(
        hex(commit, 40..=64),
        "the source commit is not 40 to 64 hex digits"
    );
    ensure!(hex(diff, 64..=64), "the source diff is not 64 hex digits");
    ensure!(
        source["dirty"].is_boolean(),
        "the source dirty flag is not a boolean"
    );
    let package_version = manifest["packageVersion"]
        .as_str()
        .context("the package version is not a string")?;
    let package: Value = serde_json::from_slice(&fs::read(root.join("package.json"))?)?;
    ensure!(
        package["version"] == package_version,
        "candidate version differs from test source"
    );
    let derived = sha256(format!("{commit}{diff}{package_version}").as_bytes());
    ensure!(
        build_id == &derived[..16],
        "candidate build ID does not match signed source metadata"
    );
    let plist = app.join("Contents/Info.plist");
    let plist_id = tool(
        "/usr/libexec/PlistBuddy",
        &[
            "-c",
            "Print :MacOSComputerUseBuildID",
            plist.to_str().context("non-UTF-8 app path")?,
        ],
        "PlistBuddy",
    )?;
    ensure!(
        plist_id.trim() == build_id,
        "signed plist and bundle manifest differ"
    );
    ensure!(
        support["version"] == 1,
        "the support manifest version is not 1"
    );
    ensure!(
        support["runtime"] == "rust",
        "the support manifest runtime is not rust"
    );
    ensure!(
        support["developmentOnly"] == true,
        "the support manifest is not development-only"
    );
    ensure!(
        support["bundleBuildId"] == build_id,
        "E2E support belongs to another bundle"
    );
    ensure!(
        support["products"].is_array(),
        "the support products are not a list"
    );
    let bundle_paths = paths(&manifest["products"])?;
    let support_paths = paths(&support["products"])?;
    ensure!(
        bundle_paths.iter().collect::<HashSet<_>>().len() == bundle_paths.len(),
        "duplicate bundle product path"
    );
    ensure!(
        support_paths.iter().collect::<HashSet<_>>().len() == support_paths.len(),
        "duplicate support product path"
    );
    ensure!(
        bundle_paths
            .iter()
            .filter(|path| **path == "Contents/MacOS/macos-computer-use-worker")
            .count()
            == 1,
        "the bundle does not list its worker exactly once"
    );
    let pick = |list: &Value, path: &str| -> Vec<Value> {
        list.as_array()
            .into_iter()
            .flatten()
            .filter(|p| p["path"] == path)
            .cloned()
            .collect()
    };
    let (aliases, bundled) = (
        pick(&support["products"], "dist/mcu-server"),
        pick(&manifest["products"], "Contents/MacOS/mcu-server"),
    );
    ensure!(
        aliases.len() == 1,
        "the support manifest does not list dist/mcu-server exactly once"
    );
    ensure!(
        bundled.len() == 1,
        "the bundle does not list mcu-server exactly once"
    );
    let (entry, product) = (&aliases[0], &bundled[0]);
    ensure!(
        entry["source"] == "signed-bundle:mcu-server",
        "the alias does not come from the signed bundle"
    );
    let entry_sha = entry["sha256"].as_str().unwrap_or_default();
    ensure!(hex(entry_sha, 64..=64), "the alias receipt has no SHA-256");
    ensure!(
        entry["bytes"] == alias_size,
        "the alias receipt size differs from the alias"
    );
    ensure!(
        entry["sha256"] == product["sha256"],
        "support receipt differs from signed bundle"
    );

    // `productExecutable(root, "mcu-server", {APP_PATH: app})`: the signed product and its receipt.
    let server = product_executable(app, "mcu-server")?;
    let server_sha = sha256(&fs::read(&server)?);
    ensure!(
        server_sha == entry_sha,
        "the signed mcu-server differs from the alias receipt"
    );
    ensure!(
        sha256(&fs::read(&alias)?) == entry_sha,
        "mcu-server alias differs from signed bundle"
    );
    let app_text = app.to_str().context("non-UTF-8 app path")?;
    tool(
        "/usr/bin/codesign",
        &["--verify", "--deep", "--strict", app_text],
        "codesign --verify",
    )?;
    ensure!(
        sha256(&fs::read(&manifest_path)?) == sha256(&manifest_bytes),
        "candidate manifest changed during verification"
    );
    ensure!(
        sha256(&fs::read(&support_path)?) == sha256(&support_bytes),
        "support manifest changed during verification"
    );
    let raw: RawSource = serde_json::from_slice(&manifest_bytes)?;
    // JSON text, because a JSON object returned through serde_json would lose the key order.
    Ok(json!(serde_json::to_string(&Identity {
        worker,
        server_alias: &alias,
        build_id,
        source: raw.source,
        source_scope: "signed build metadata; diff covers tracked changes only",
        bundle_manifest_sha256: sha256(&manifest_bytes),
        support_manifest_sha256: sha256(&support_bytes),
        worker_sha256: sha256(&fs::read(worker)?),
        server_sha256: entry_sha,
    })?))
}
