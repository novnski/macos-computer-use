//! The frozen legacy baseline: what is on disk must be exactly what its manifest states.
use super::{
    Digest, WORKER_APP, WORKER_MAIN, contained, digest, is_hex,
    json::{Json, js_string, member, read_json, text, write_text},
    resolve,
};
use crate::provenance::sha256;
use anyhow::{Context, Result, bail, ensure};
use std::{
    fmt::Write as _,
    fs,
    os::unix::fs::PermissionsExt,
    path::Path,
    process::{Command, Stdio},
    thread,
    time::{Duration, Instant},
};

enum Entry {
    File {
        sha256: String,
        bytes: u64,
        mode: u32,
    },
    Link {
        target: String,
    },
}

/// Every entry below the baseline except its manifest. Links are recorded, never followed.
fn inventory(root: &Path, directory: &Path, entries: &mut Vec<(String, Entry)>) -> Result<()> {
    for item in fs::read_dir(directory)? {
        let item = item?;
        let full = item.path();
        let name = full.strip_prefix(root)?.to_string_lossy().into_owned();
        if name == "baseline-manifest.json" {
            continue;
        }
        let kind = item.file_type()?;
        if kind.is_symlink() {
            let target = fs::read_link(&full)?;
            ensure!(!target.is_absolute(), "Absolute frozen symlink: {name}");
            ensure!(
                fs::canonicalize(&full)?
                    .strip_prefix(root)
                    .is_ok_and(|rest| !rest.as_os_str().is_empty()),
                "Escaping frozen symlink: {name}"
            );
            let target = target.to_string_lossy().into_owned();
            entries.push((name, Entry::Link { target }));
        } else if kind.is_dir() {
            inventory(root, &full, entries)?;
        } else {
            ensure!(kind.is_file(), "Unsupported frozen entry: {name}");
            let Digest { sha256, bytes } = digest(&full.to_string_lossy())?;
            let mode = fs::symlink_metadata(&full)?.permissions().mode() & 0o777;
            entries.push((
                name,
                Entry::File {
                    sha256,
                    bytes,
                    mode,
                },
            ));
        }
    }
    Ok(())
}

/// Whether a manifest entry states exactly what is on disk. A manifest that was not rebuilt may
/// leave the mode out.
fn declares(declared: &Json, actual: &Entry, rebuilt: bool) -> bool {
    match actual {
        Entry::File {
            sha256,
            bytes,
            mode,
        } => {
            let stated = declared.get("mode");
            text(declared, "kind") == Some("file")
                && text(declared, "sha256") == Some(sha256.as_str())
                && declared.get("bytes").is_some_and(|b| b.is_integer(*bytes))
                && match stated {
                    None | Some(Json::Null) if !rebuilt => true,
                    stated => stated.is_some_and(|m| m.is_integer(u64::from(*mode))),
                }
        }
        Entry::Link { target } => {
            text(declared, "kind") == Some("symlink")
                && text(declared, "target") == Some(target.as_str())
        }
    }
}

fn codesign_verify(app: &str) -> Result<()> {
    let mut child = Command::new("/usr/bin/codesign")
        .args(["--verify", "--deep", "--strict", app])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .spawn()
        .context("start /usr/bin/codesign")?;
    let deadline = Instant::now() + Duration::from_secs(30);
    loop {
        if let Some(status) = child.try_wait()? {
            ensure!(status.success(), "codesign rejected {app}");
            return Ok(());
        }
        if Instant::now() >= deadline {
            child.kill()?;
            child.wait()?;
            bail!("codesign verification of {app} timed out");
        }
        thread::sleep(Duration::from_millis(20));
    }
}

pub(super) struct Baseline {
    pub(super) root: String,
    pub(super) document: Json,
    pub(super) manifest: Digest,
    pub(super) app: String,
    pub(super) main: Digest,
    pub(super) inventory_sha256: String,
}

/// The complete-inventory gate for preserved legacy comparison inputs.
pub(super) fn verify_frozen_baseline(directory: &str) -> Result<Baseline> {
    let root_path = fs::canonicalize(directory).with_context(|| format!("resolve {directory}"))?;
    let root = root_path.to_string_lossy().into_owned();
    let manifest_path = format!("{root}/baseline-manifest.json");
    let manifest = read_json(&manifest_path)?;
    ensure!(
        member(&manifest, "kind")?.and_then(Json::text) == Some("frozen-pre-cutover-baseline"),
        "{manifest_path} is not a frozen pre-cutover baseline"
    );
    let files = match manifest.get("files") {
        Some(Json::List(files)) if !files.is_empty() => files,
        _ => bail!("{manifest_path} lists no files"),
    };
    let rebuilt = manifest.get("rebuilt").is_some_and(Json::truthy);
    if rebuilt {
        for entry in files {
            if member(entry, "kind")?.and_then(Json::text) != Some("file") {
                continue;
            }
            let path = js_string(entry.get("path"));
            let integer = |key: &str, limit: f64| {
                matches!(entry.get(key), Some(Json::Number(value))
                    if value.fract() == 0.0 && (0.0..=limit).contains(value))
            };
            ensure!(integer("mode", 511.0), "Invalid rebuilt file mode: {path}");
            ensure!(
                integer("bytes", 9_007_199_254_740_991.0),
                "Invalid rebuilt file bytes: {path}"
            );
            ensure!(
                text(entry, "sha256").is_some_and(|sha| is_hex(sha, 64)),
                "Invalid rebuilt file SHA256: {path}"
            );
        }
    }
    let by_units = |a: &str, b: &str| a.encode_utf16().cmp(b.encode_utf16());
    let mut actual = Vec::new();
    inventory(&root_path, &root_path, &mut actual)?;
    actual.sort_by(|a, b| by_units(&a.0, &b.0));
    let mut declared = Vec::new();
    for entry in files {
        let path = member(entry, "path")?.and_then(Json::text).filter(|path| {
            contained(path) && resolve(&root, path) != root && *path != "baseline-manifest.json"
        });
        let path = path.context("A frozen manifest path leaves the baseline")?;
        ensure!(
            matches!(text(entry, "kind"), Some("file" | "symlink")),
            "Unsupported frozen manifest entry: {path}"
        );
        declared.push((path, entry));
    }
    declared.sort_by(|a, b| by_units(a.0, b.0));
    ensure!(
        actual.len() == declared.len()
            && actual
                .iter()
                .zip(&declared)
                .all(|(actual, declared)| actual.0 == declared.0
                    && declares(declared.1, &actual.1, rebuilt)),
        "Frozen inventory is incomplete or changed"
    );
    let mut listing = String::from("[");
    for (index, (path, entry)) in actual.iter().enumerate() {
        listing.push_str(if index == 0 {
            "{\"path\":"
        } else {
            ",{\"path\":"
        });
        write_text(path, &mut listing);
        match entry {
            Entry::File {
                sha256,
                bytes,
                mode,
            } => {
                let _ = write!(
                    listing,
                    ",\"kind\":\"file\",\"sha256\":\"{sha256}\",\"bytes\":{bytes},\"mode\":{mode}}}"
                );
            }
            Entry::Link { target } => {
                listing.push_str(",\"kind\":\"symlink\",\"target\":");
                write_text(target, &mut listing);
                listing.push('}');
            }
        }
    }
    listing.push(']');
    let inventory_sha256 = sha256(listing.as_bytes());
    let pinned = text(&manifest, "inventorySha256") == Some(inventory_sha256.as_str());
    if rebuilt {
        let hex = |key: &str, length| is_hex(&js_string(manifest.get(key)), length);
        ensure!(
            manifest.get("originalBytesRecovered") == Some(&Json::Bool(false))
                && hex("sourceCommit", 40)
                && hex("sourceTree", 40)
                && text(&manifest, "architecture") == Some("arm64")
                && pinned
                && hex("reconstructionReceiptSha256", 64)
                && hex("sourceArchiveSha256", 64),
            "{manifest_path} does not carry a valid reconstruction record"
        );
    } else if manifest.get("inventorySha256").is_some_and(Json::truthy) {
        ensure!(pinned, "{manifest_path} pins another inventory");
    }
    let app = format!("{root}/{WORKER_APP}");
    codesign_verify(&app)?;
    Ok(Baseline {
        manifest: digest(&manifest_path)?,
        document: manifest,
        main: digest(&format!("{app}/{WORKER_MAIN}"))?,
        root,
        app,
        inventory_sha256,
    })
}
