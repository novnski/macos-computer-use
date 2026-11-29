//! File receipts for the staged, signed, and stapled app bundle.
use super::{
    build_targets::{MAIN, PRODUCTS},
    provenance::sha256,
};
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use std::{collections::BTreeSet, fs, os::unix::fs::PermissionsExt, path::Path};

pub(super) const MANIFEST: &str = "Contents/Resources/rust-build-manifest.json";
const SEAL: &str = "Contents/_CodeSignature/CodeResources";
const STAPLER_TICKET: &str = "Contents/CodeResources";
const REQUIRED: &[&str] = &[
    "Contents/Info.plist",
    "Contents/Helpers/macOS Computer Use Scripts.app/Contents/Info.plist",
    "Contents/Helpers/macOS Computer Use Scripts.app/Contents/_CodeSignature/CodeResources",
    "Contents/Resources/AppIcon.icns",
    "Contents/Resources/Assets.car",
    "Contents/Resources/mcp/skills/macos-computer-use/SKILL.md",
];

fn javascript_file(path: &str) -> bool {
    let lower = path.to_ascii_lowercase();
    let source = lower.strip_suffix(".map").unwrap_or(&lower);
    source.rsplit_once('.').is_some_and(|(_, suffix)| {
        matches!(
            suffix,
            "js" | "cjs" | "mjs" | "jsx" | "ts" | "cts" | "mts" | "tsx"
        )
    })
}

fn role(path: &str) -> Option<&'static str> {
    if let Some(product) = PRODUCTS.iter().find(|product| product.path == path) {
        return Some(product.role);
    }
    match path {
        MANIFEST => Some("build-manifest"),
        "Contents/Resources/AppIcon.icns" | "Contents/Resources/Assets.car" => Some("app-icon"),
        SEAL
        | "Contents/Helpers/macOS Computer Use Scripts.app/Contents/_CodeSignature/CodeResources" => {
            Some("bundle-seal")
        }
        "Contents/Info.plist"
        | "Contents/Helpers/macOS Computer Use Scripts.app/Contents/Info.plist" => {
            Some("bundle-metadata")
        }
        _ if path.starts_with("Contents/Resources/mcp/skills/") && !javascript_file(path) => {
            Some("skill")
        }
        _ => None,
    }
}

fn role_mode(role: Option<&str>) -> u32 {
    if PRODUCTS.iter().any(|product| Some(product.role) == role) {
        0o755
    } else {
        0o644
    }
}

fn walk(app: &Path, dir: &Path, entries: &mut BTreeSet<String>) -> Result<()> {
    for entry in fs::read_dir(dir).with_context(|| format!("read {}", dir.display()))? {
        let entry = entry?;
        let kind = entry.file_type()?;
        let path = entry.path();
        if kind.is_dir() {
            walk(app, &path, entries)?;
        } else if kind.is_file() {
            entries.insert(
                path.strip_prefix(app)?
                    .to_str()
                    .context("non-UTF-8 package path")?
                    .to_owned(),
            );
        } else {
            bail!(
                "package inventory refuses non-regular file {}",
                path.display()
            );
        }
    }
    Ok(())
}

fn paths(app: &Path) -> Result<BTreeSet<String>> {
    let mut found = BTreeSet::new();
    walk(app, app, &mut found)?;
    Ok(found)
}

pub fn normalize(app: &Path) -> Result<()> {
    for path in paths(app)? {
        fs::set_permissions(
            app.join(&path),
            fs::Permissions::from_mode(role_mode(role(&path))),
        )?;
    }
    Ok(())
}

fn file_receipt(app: &Path, path: &str, role: &str) -> Result<Value> {
    let absolute = app.join(path);
    let content = fs::read(&absolute).with_context(|| format!("read {path}"))?;
    Ok(json!({
        "path": path, "role": role, "mode": fs::symlink_metadata(absolute)?.permissions().mode() & 0o777,
        "bytes": content.len(), "sha256": sha256(&content),
    }))
}

pub fn inventory(app: &Path) -> Result<Value> {
    let mut found = paths(app)?;
    // The manifest and outer signature will be written after this inventory.
    found.extend([MAIN, SEAL, MANIFEST].map(str::to_owned));
    let mut resources = Vec::with_capacity(found.len());
    for path in found {
        let role =
            role(&path).with_context(|| format!("package inventory has no role for {path}"))?;
        let mut entry = if matches!(path.as_str(), MAIN | SEAL | MANIFEST) {
            json!({"path": path, "role": role, "mode": role_mode(Some(role)), "sealedByBundle": true})
        } else {
            file_receipt(app, &path, role)?
        };
        entry["kind"] = json!("file");
        resources.push(entry);
    }
    Ok(Value::Array(resources))
}

fn safe_path(path: &str) -> bool {
    path.starts_with("Contents/")
        && !path.contains('\\')
        && path.split('/').all(|part| !matches!(part, "" | "." | ".."))
}

/// Resolve the canonical app executable selected by guest probe suites.
pub(super) fn suite_worker(root: &Path) -> Result<std::path::PathBuf> {
    use std::{env, process::Command, time::Duration};
    let app =
        if let Some(path) = env::var_os("MACOS_COMPUTER_USE_RUST_APP").filter(|p| !p.is_empty()) {
            let path = env::current_dir()?.join(path);
            let bundle = path
                .ancestors()
                .nth(3)
                .filter(|p| p.extension().is_some_and(|e| e == "app") && p.join(MAIN) == path)
                .context(
                    "RUST_APP must select the canonical main inside a verified signed app bundle",
                )?;
            bundle.to_owned()
        } else {
            root.join("build/macOS Computer Use Worker.app")
        };
    let binary = app.join(MAIN);
    let manifest: Value = serde_json::from_slice(&fs::read(app.join(MANIFEST))?)?;
    ensure!(
        manifest["runtime"] == "rust"
            && manifest["buildId"]
                .as_str()
                .is_some_and(|id| !id.is_empty()),
        "invalid Rust product manifest"
    );
    let product = manifest["products"]
        .as_array()
        .and_then(|rows| rows.iter().find(|r| r["path"] == MAIN))
        .context("missing worker in Rust product manifest")?;
    ensure!(binary.is_file(), "missing worker executable");
    if product["sealedByBundle"] == true && product.get("sha256").is_none() {
        let checked = super::build_process::capture(
            Command::new("/usr/bin/codesign")
                .args(["--verify", "--deep", "--strict"])
                .arg(&app),
            Some(Duration::from_secs(30)),
        )?;
        ensure!(
            checked.code == 0 && !checked.exceeded,
            "worker bundle signature verification failed: {}",
            String::from_utf8_lossy(&checked.stderr)
        );
    } else {
        ensure!(
            product["sha256"].as_str() == Some(sha256(&fs::read(&binary)?).as_str()),
            "worker differs from its build receipt"
        );
    }
    Ok(binary)
}

pub(super) fn verify_manifest_products(m: &Value) -> Result<&[Value]> {
    ensure!(
        m["runtime"] == "rust" && m["buildId"].as_str().is_some_and(|s| !s.is_empty()),
        "invalid Rust product manifest"
    );
    let declared = m["products"]
        .as_array()
        .context("missing native products")?;
    let resources = m["resources"]
        .as_array()
        .context("missing sealed resources")?;
    ensure!(
        declared.len() == PRODUCTS.len(),
        "unexpected number of native products"
    );
    for product in PRODUCTS {
        let path = product.path;
        let d = declared
            .iter()
            .find(|p| p["path"] == path)
            .with_context(|| format!("missing native product {path}"))?;
        let r = resources
            .iter()
            .find(|p| p["path"] == path)
            .with_context(|| format!("missing sealed native product {path}"))?;
        let matches = if path == MAIN {
            r["sealedByBundle"] == true && d["sealedByBundle"] == true && d.get("sha256").is_none()
        } else {
            r["sha256"].as_str().is_some_and(|s| !s.is_empty())
                && r["sha256"] == d["sha256"]
                && d["sealedByBundle"] != true
        };
        ensure!(
            matches && r["role"] == product.role,
            "Native product differs from bundle inventory: {path}"
        );
    }
    Ok(declared)
}

pub fn verify(app: &Path, expected: &Value, sealed: bool) -> Result<()> {
    let problems = problems(app, expected, sealed, false)?;
    ensure!(problems.is_empty(), "{}", problems.join("\n"));
    Ok(())
}

pub(super) fn predecessor_problems(app: &Path, expected: &Value) -> Result<Vec<String>> {
    let historical = expected.as_array().is_some_and(|rows| {
        rows.iter()
            .any(|r| r["path"] == crate::historical_inventory::HOST)
    });
    problems(app, expected, true, historical)
}

fn problems(app: &Path, expected: &Value, sealed: bool, historical: bool) -> Result<Vec<String>> {
    let resources = expected
        .as_array()
        .context("manifest has no resources inventory")?;
    // Reject links before resolving manifest paths, including links to directories.
    let found = paths(app)?;
    let mut declared = BTreeSet::new();
    let mut problems = Vec::new();
    for entry in resources {
        let path = entry["path"].as_str().unwrap_or_default();
        if !safe_path(path) {
            problems.push(format!("unsafe path {}", entry["path"]));
            continue;
        }
        if !declared.insert(path) {
            problems.push(format!("duplicate {path}"));
        }
        if entry["kind"] != "file" {
            problems.push(format!("unsupported kind {} for {path}", entry["kind"]));
        }
        let declared_role = entry["role"].as_str();
        let expected_role = if historical {
            crate::historical_inventory::role(path).or_else(|| role(path))
        } else {
            role(path)
        };
        if expected_role.is_none() || expected_role != declared_role {
            problems.push(format!("wrong role {} for {path}", entry["role"]));
        }
        let mode = entry["mode"].as_u64();
        let expected_mode = if historical && declared_role == Some("browser-host") {
            0o755
        } else {
            role_mode(declared_role)
        };
        if mode != Some(u64::from(expected_mode)) {
            problems.push(format!("declared mode is wrong for {path}"));
        }
        let by_bundle = entry["sealedByBundle"].as_bool() == Some(true);
        if by_bundle && !matches!(path, MAIN | SEAL | MANIFEST) {
            problems.push(format!("{path} cannot be sealed-only"));
        }
        if by_bundle && !sealed && matches!(path, SEAL | MANIFEST) {
            continue;
        }
        if !found.contains(path) {
            problems.push(format!(
                "missing {} {path}",
                declared_role.unwrap_or("file")
            ));
            continue;
        }
        let absolute = app.join(path);
        let actual_mode = fs::symlink_metadata(&absolute)?.permissions().mode() & 0o777;
        if Some(u64::from(actual_mode)) != mode {
            problems.push(format!(
                "mode {actual_mode:o} for {path}, expected {:o}",
                mode.unwrap_or_default()
            ));
        }
        if !by_bundle {
            let content = fs::read(absolute)?;
            if entry["bytes"].as_u64() != Some(content.len() as u64)
                || entry["sha256"].as_str() != Some(sha256(&content).as_str())
            {
                problems.push(format!("content differs for {path}"));
            }
        }
    }
    for path in &found {
        if path != STAPLER_TICKET && !declared.contains(path.as_str()) {
            problems.push(format!("undeclared file {path}"));
        }
    }
    for product in PRODUCTS {
        if !declared.contains(product.path) {
            problems.push(format!(
                "missing required {} {}",
                product.role, product.path
            ));
        }
    }
    for &path in REQUIRED {
        if !declared.contains(path) {
            problems.push(format!("missing required {path}"));
        }
    }
    if historical {
        crate::historical_inventory::check(app, &declared, &mut problems)?;
    }
    Ok(problems)
}

pub fn files(app: &Path) -> Result<Value> {
    Ok(Value::Array(file_rows(app, false)?))
}
pub(super) fn predecessor_files(app: &Path, resources: &Value) -> Result<Vec<Value>> {
    let historical = resources.as_array().is_some_and(|rows| {
        rows.iter()
            .any(|r| r["path"] == crate::historical_inventory::HOST)
    });
    file_rows(app, historical)
}
fn file_rows(app: &Path, historical: bool) -> Result<Vec<Value>> {
    let mut receipts = Vec::new();
    for path in paths(app)? {
        receipts.push(file_receipt(
            app,
            &path,
            if path == STAPLER_TICKET {
                "stapler-ticket"
            } else {
                (if historical {
                    crate::historical_inventory::role(&path).or_else(|| role(&path))
                } else {
                    role(&path)
                })
                .with_context(|| format!("unexpected package file {path}"))?
            },
        )?);
    }
    Ok(receipts)
}
