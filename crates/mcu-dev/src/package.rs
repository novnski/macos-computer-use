use std::{
    env, fs,
    fs::File,
    os::unix::fs::PermissionsExt,
    path::{Path, PathBuf},
    process::Command,
};

use anyhow::{Context, Result, ensure};
use chrono::Utc;
use serde_json::{Value, json};

use super::{
    build_targets::{MAIN, PRODUCTS},
    inventory,
    macho::{Signer, stage_products},
    provenance::{sha256, source},
    resources,
};

pub(super) const APP_NAME: &str = "macOS Computer Use Worker.app";
const HELPER: &str = "Contents/Helpers/macOS Computer Use Scripts.app";

fn json_file(path: &Path, value: &Value) -> Result<()> {
    let mut bytes = serde_json::to_vec_pretty(value)?;
    bytes.push(b'\n');
    fs::write(path, bytes).with_context(|| format!("writing {}", path.display()))
}

fn recover(destination: &Path) -> Result<()> {
    if destination.try_exists()? {
        return Ok(());
    }
    let name = destination.file_name().context("missing app name")?;
    let mut prefix = name.to_os_string();
    prefix.push(".previous-");
    let mut previous = Vec::new();
    for entry in fs::read_dir(destination.parent().context("missing app directory")?)? {
        let entry = entry?;
        if entry
            .file_name()
            .as_encoded_bytes()
            .starts_with(prefix.as_encoded_bytes())
        {
            previous.push(entry.path());
        }
    }
    ensure!(
        previous.len() <= 1,
        "ambiguous interrupted generations: {previous:?}"
    );
    if let Some(path) = previous.first() {
        fs::rename(path, destination).context("restoring interrupted app promotion")?;
    }
    Ok(())
}

fn lock_parent(destination: &Path) -> Result<File> {
    let directory = File::open(destination.parent().context("missing app directory")?)?;
    // Serialize the two promotion renames even when different checkouts share --out.
    directory
        .lock()
        .context("locking app destination for promotion")?;
    Ok(directory)
}

fn promote(app: &Path, destination: &Path) -> Result<()> {
    let _lock = lock_parent(destination)?;
    recover(destination)?;
    let mut previous = destination.as_os_str().to_os_string();
    previous.push(format!(".previous-{}", std::process::id()));
    let previous = PathBuf::from(previous);
    let replaced = destination.try_exists()?;
    if replaced {
        ensure!(
            !previous.try_exists()?,
            "existing backup at {}",
            previous.display()
        );
        fs::rename(destination, &previous).context("saving previous app generation")?;
    }
    if let Err(error) = fs::rename(app, destination) {
        if replaced {
            fs::rename(&previous, destination).with_context(|| {
                format!(
                    "promotion failed ({error}); restoring {}",
                    previous.display()
                )
            })?;
        }
        return Err(error).context("promoting signed app");
    }
    if replaced {
        fs::remove_dir_all(previous).context("removing replaced app generation")?;
    }
    Ok(())
}

fn signed_product(app: &Path, product: &mut Value) -> Result<()> {
    let relative = product["path"].as_str().context("missing product path")?;
    let bytes = fs::read(app.join(relative)).with_context(|| format!("reading {relative}"))?;
    product["bytes"] = json!(bytes.len());
    product["sha256"] = json!(sha256(&bytes));
    Ok(())
}

pub fn build(root: &Path, out: Option<&Path>, skip_build: bool) -> Result<()> {
    let top = Command::new("git")
        .args(["rev-parse", "--show-toplevel"])
        .current_dir(root)
        .output()?;
    ensure!(
        top.status.success() && Path::new(std::str::from_utf8(&top.stdout)?.trim_end()) == root,
        "expected Git checkout root at {}",
        root.display()
    );
    let before = source(root)?;
    let package: Value = serde_json::from_slice(&fs::read(root.join("package.json"))?)?;
    let version = package["version"]
        .as_str()
        .context("missing package version")?;
    let workspace = fs::read_to_string(root.join("Cargo.toml"))?;
    for product in PRODUCTS {
        let package = product.package;
        ensure!(
            workspace.contains(&format!("\"crates/{package}\"")),
            "missing Rust package {package}"
        );
    }

    let dir = root.join("build");
    let destination = match out {
        Some(path) => std::path::absolute(path)?,
        None => dir.join(APP_NAME),
    };
    fs::create_dir_all(&dir)?;
    fs::create_dir_all(destination.parent().context("missing app directory")?)?;
    {
        let _lock = lock_parent(&destination)?;
        recover(&destination)?;
    }
    let timestamp = Utc::now().format("%Y-%m-%dT%H-%M-%S-%3fZ");
    let staging = tempfile::Builder::new()
        .prefix("rust-staging-")
        .tempdir_in(&dir)?;
    let app = staging.path().join(APP_NAME);
    let executables = app.join("Contents/MacOS");
    fs::create_dir_all(&executables)?;
    fs::create_dir_all(app.join(HELPER).join("Contents/MacOS"))?;
    let universal = env::var_os("MACOS_COMPUTER_USE_UNIVERSAL").as_deref() == Some("1".as_ref());
    let signer = Signer::discover()?;
    let commit = before["commit"].as_str().context("missing source commit")?;
    let diff = before["diff"].as_str().context("missing source diff")?;
    let hash = sha256(format!("{commit}{diff}{version}").as_bytes());
    let build_id = &hash[..16];

    let mut products = stage_products(root, &app, staging.path(), universal, skip_build)?;
    resources::stage(root, &app, staging.path(), version, build_id)?;
    inventory::normalize(&app)?;
    for entry in fs::read_dir(&executables)? {
        let path = entry?.path();
        if path != app.join(MAIN) {
            let name = path
                .file_name()
                .and_then(|name| name.to_str())
                .context("invalid executable name")?;
            signer.sign(
                &path,
                Some(&format!("dev.novnski.macos-computer-use.{name}")),
                None,
            )?;
        }
    }
    signer.sign(
        &app.join(HELPER),
        Some("dev.novnski.macos-computer-use.scripts"),
        Some(&staging.path().join("scripts.entitlements")),
    )?;
    let mut manifest_products = Vec::with_capacity(products.len());
    for product in &mut products {
        if product["path"] == MAIN {
            // The outer signature changes the main executable after this manifest is written.
            manifest_products.push(json!({"path": MAIN, "dependencies": product["dependencies"], "sealedByBundle": true}));
        } else {
            signed_product(&app, product)?;
            manifest_products.push(product.clone());
        }
    }
    let inventory = inventory::inventory(&app)?;
    inventory::verify(&app, &inventory, false)?;
    let manifest = app.join("Contents/Resources/rust-build-manifest.json");
    json_file(
        &manifest,
        &json!({
            "version": 1, "runtime": "rust", "buildId": build_id, "packageVersion": version,
            "source": before, "universal": universal, "products": manifest_products, "resources": inventory,
        }),
    )?;
    fs::set_permissions(&manifest, fs::Permissions::from_mode(0o644))?;
    signer.sign(&app, Some("dev.novnski.macos-computer-use.worker"), None)?;
    let verify = Command::new("/usr/bin/codesign")
        .args(["--verify", "--deep", "--strict"])
        .arg(&app)
        .output()?;
    ensure!(
        verify.status.success(),
        "signed app failed verification: {}",
        String::from_utf8_lossy(&verify.stderr)
    );
    inventory::verify(&app, &inventory, true)?;
    for product in &mut products {
        signed_product(&app, product)?;
    }
    let files = inventory::files(&app)?;
    ensure!(
        source(root)? == before,
        "source changed during Rust product build"
    );
    let receipt = staging.path().join("receipt.json");
    json_file(
        &receipt,
        &json!({"ok": true, "candidate": destination, "buildId": build_id, "source": before,
        "universal": universal, "products": products, "files": files}),
    )?;
    promote(&app, &destination)?;
    fs::rename(receipt, dir.join(format!("rust-build-{timestamp}.json")))?;
    let mut result =
        json!({"candidate":destination,"buildId":build_id,"universal":universal,"runtime":"rust"});
    if env::var_os("MCU_RECORD_PRODUCT_OUTPUT").as_deref() == Some("1".as_ref()) {
        result["phaseInventorySha256"] = json!(sha256(&serde_json::to_vec(&files)?));
    }
    println!("{result}");
    Ok(())
}
