//! Build the independent guest pasteboard probe from the checkout selected by the caller.
use crate::{macho::Signer, provenance::sha256};
use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    fs,
    io::Write,
    os::unix::fs::{OpenOptionsExt, PermissionsExt},
    path::Path,
    process::{Command, Output},
};

const NAME: &str = "clipboard-bridge";
const SOURCES: [&str; 2] = ["native/ClipboardCore.swift", "native/Clipboard.swift"];
const FLAGS: [&str; 6] = [
    "-parse-as-library",
    "-O",
    "-framework",
    "AppKit",
    "-framework",
    "UniformTypeIdentifiers",
];

#[derive(Serialize, Deserialize)]
struct CacheEntry {
    key: String,
    sha256: String,
}

fn xcrun(root: &Path, args: &[&str]) -> Result<Output> {
    let out = Command::new("xcrun")
        .current_dir(root)
        .args(args)
        .output()?;
    ensure!(
        out.status.success(),
        "xcrun {args:?}: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    Ok(out)
}

fn write_atomic(path: &Path, bytes: &[u8], mode: u32) -> Result<()> {
    let mut file =
        tempfile::NamedTempFile::new_in(path.parent().context("missing output directory")?)?;
    file.write_all(bytes)?;
    file.as_file()
        .set_permissions(fs::Permissions::from_mode(mode))?;
    file.persist(path)?;
    Ok(())
}

fn cached_binary(binary: &Path, metadata: &Path, key: &str) -> Option<Vec<u8>> {
    let entry: CacheEntry = serde_json::from_slice(&fs::read(metadata).ok()?).ok()?;
    if entry.key != key {
        return None;
    }
    let bytes = fs::read(binary).ok()?;
    (sha256(&bytes) == entry.sha256).then_some(bytes)
}

pub(super) fn stage(root: &Path, arch: &str) -> Result<Value> {
    ensure!(
        matches!(arch, "arm64" | "x86_64"),
        "invalid Swift fixture architecture: {arch}"
    );
    let build = root.join("build");
    let dist = root.join("dist");
    let cache = build.join("swift-cache");
    fs::create_dir_all(&cache)?;
    fs::create_dir_all(&dist)?;

    // A build can select different Swift sources or targets in the same checkout.
    // Keep the compiler cache, unsigned debug output and staged signature with one writer.
    let writer = fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .mode(0o600)
        .open(build.join(".clipboard-fixture.lock"))?;
    writer.lock().context("locking clipboard fixture outputs")?;

    let target = format!("{arch}-apple-macos14.2");
    let compiler = xcrun(root, &["swiftc", "--version"])?;
    let sdk = String::from_utf8(xcrun(root, &["--show-sdk-path"])?.stdout)?;
    let sdk = Path::new(sdk.trim());
    let sdk_settings = fs::read(sdk.join("SDKSettings.json"))?;
    let sources = SOURCES
        .iter()
        .map(|&name| Ok((name, fs::read(root.join(name))?)))
        .collect::<Result<Vec<_>>>()?;
    let inputs: Vec<_> = sources
        .iter()
        .map(|(name, bytes)| (name, sha256(bytes)))
        .collect();
    let key = sha256(&serde_json::to_vec(&(
        sha256(include_bytes!("clipboard_fixture.rs")),
        &target,
        FLAGS,
        inputs,
        sha256(&compiler.stdout),
        sha256(&compiler.stderr),
        sdk,
        sha256(&sdk_settings),
    ))?);
    let cached = cache.join(NAME);
    let metadata = cache.join("clipboard-bridge.json");
    let bytes = match cached_binary(&cached, &metadata, &key) {
        Some(bytes) => {
            eprintln!("Swift cache hit: {NAME}");
            bytes
        }
        None => {
            // Feed Swift the same bytes that were hashed, even during a concurrent source edit.
            let workspace = tempfile::tempdir_in(&build)?;
            fs::create_dir(workspace.path().join("native"))?;
            for (name, bytes) in sources {
                fs::write(workspace.path().join(name), bytes)?;
            }
            let executable = workspace.path().join(NAME);
            let status = Command::new("xcrun")
                .current_dir(workspace.path())
                .args(["swiftc", "-target", &target])
                .args(FLAGS)
                .args(SOURCES)
                .arg("-o")
                .arg(&executable)
                .stdout(std::io::stderr())
                .status()
                .context("compiling the clipboard fixture")?;
            ensure!(
                status.success(),
                "clipboard fixture compiler exited with {status}"
            );
            let bytes = fs::read(executable)?;
            let entry = CacheEntry {
                key,
                sha256: sha256(&bytes),
            };
            write_atomic(&cached, &bytes, 0o755)?;
            write_atomic(&metadata, &serde_json::to_vec(&entry)?, 0o600)?;
            bytes
        }
    };

    // A signing refusal must leave both published executables intact.
    let workspace = tempfile::tempdir_in(&dist)?;
    let signed = workspace.path().join(NAME);
    fs::write(&signed, &bytes)?;
    fs::set_permissions(&signed, fs::Permissions::from_mode(0o755))?;
    Signer::discover()?.sign_fixture(&signed, "dev.novnski.macos-computer-use.clipboard")?;
    let signed_bytes = fs::read(&signed)?;
    write_atomic(&build.join(NAME), &bytes, 0o755)?;
    fs::rename(signed, dist.join(NAME))?;
    Ok(
        json!({"path": "dist/clipboard-bridge", "sha256": sha256(&signed_bytes), "bytes": signed_bytes.len(), "source": "swift:native/Clipboard.swift"}),
    )
}
