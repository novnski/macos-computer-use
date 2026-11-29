//! Stage development fixtures separately from the signed bundle and publish their two receipts.
use crate::{build_process, inventory, package::APP_NAME, provenance::sha256, upgrade_inputs};
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::{
    fs,
    fs::File,
    io::{self, Seek, Write},
    os::unix::fs::{OpenOptionsExt, PermissionsExt},
    path::Path,
    process::Command,
};

const RECEIPTS: [&str; 2] = [
    "build/e2e-support-manifest.json",
    "dist/rust-build-manifest.json",
];

fn unlink(path: &Path) -> Result<()> {
    match fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e.into()),
    }
}
fn invalidate(root: &Path) -> Result<()> {
    for r in RECEIPTS {
        unlink(&root.join(r))?;
    }
    Ok(())
}
fn publish(root: &Path, receipt: &Value) -> Result<()> {
    let mut raw = serde_json::to_vec_pretty(receipt)?;
    raw.push(b'\n');
    let mut files = Vec::new();
    // The host preparation reader opens the build receipt as its commit marker.
    for name in RECEIPTS.into_iter().rev() {
        let dest = root.join(name);
        let mut file = tempfile::NamedTempFile::new_in(dest.parent().unwrap())?;
        file.write_all(&raw)?;
        files.push((file, dest));
    }
    for (file, dest) in files {
        if let Some(code) = build_process::cancellation() {
            invalidate(root)?;
            anyhow::bail!("support publication cancelled ({code})");
        }
        if let Err(e) = file.persist(dest) {
            invalidate(root)?;
            return Err(e.into());
        }
    }
    Ok(())
}

fn alias(root: &Path, source: &Path, dest: &str, origin: &str) -> Result<Value> {
    let dest_path = root.join(dest);
    let tmp =
        tempfile::NamedTempFile::new_in(dest_path.parent().context("missing alias directory")?)?;
    let data = fs::read(source).with_context(|| format!("read {}", source.display()))?;
    tmp.as_file().write_all(&data)?;
    tmp.as_file()
        .set_permissions(fs::Permissions::from_mode(0o755))?;
    tmp.persist(dest_path)?;
    Ok(json!({"path":dest,"sha256":sha256(&data),"bytes":data.len(),"source":origin}))
}

fn target(m: &Value) -> Option<&'static str> {
    (m["universal"] == true).then_some(if cfg!(target_arch = "aarch64") {
        "aarch64-apple-darwin"
    } else {
        "x86_64-apple-darwin"
    })
}

fn check_products(root: &Path, receipt: &Value, candidate: &Value) -> Result<()> {
    let products = receipt["products"]
        .as_array()
        .context("missing support products")?;
    let aliases = ["mcu-server", "mcu-gateway", "mcu-substitution-guard"];
    let origins = [
        "guarded-rust-build:mcu-dev",
        "signed-bundle:mcu-server",
        "signed-bundle:mcu-gateway",
        "signed-bundle:mcu-substitution-guard",
        "guarded-rust-build:examples/telemetry-probe",
        "guarded-rust-build:examples/rm044_transport_fixture",
        "guarded-rust-build:examples/owner_protocol_fixture",
        "swift:native/Clipboard.swift",
    ];
    let expected = [
        "dist/mcu-dev",
        "dist/mcu-server",
        "dist/mcu-gateway",
        "dist/mcu-substitution-guard",
        "build/rust-telemetry-probe",
        "dist/rm044-transport-fixture",
        "dist/mcu-owner-protocol-fixture",
        "dist/clipboard-bridge",
    ];
    ensure!(
        products.len() == expected.len()
            && receipt["version"] == 1
            && receipt["target"] == target(candidate).unwrap_or("native")
            && receipt["bundleBuildId"] == candidate["buildId"]
            && receipt["runtime"] == "rust"
            && receipt["developmentOnly"] == true,
        "support manifest does not describe this candidate"
    );
    for ((row, path), origin) in products.iter().zip(expected).zip(origins) {
        ensure!(
            row["source"] == origin,
            "incorrect support origin for {path}"
        );
        ensure!(row["path"] == path, "unexpected support product for {path}");
        let file = root.join(path);
        let metadata = fs::symlink_metadata(&file)?;
        ensure!(
            metadata.is_file()
                && metadata.permissions().mode() & 0o777 == 0o755
                && row["bytes"] == metadata.len(),
            "incorrect staged executable {path}"
        );
        let digest = sha256(&fs::read(file)?);
        ensure!(row["sha256"] == digest, "changed support product {path}");
        if path == "dist/mcu-dev" {
            ensure!(
                sha256(&fs::read(root.join("target/debug/mcu-dev"))?) == digest,
                "staged developer binary differs from its build"
            );
        }
        if let Some(name) = path.strip_prefix("dist/").filter(|n| aliases.contains(n)) {
            let relative = format!("Contents/MacOS/{name}");
            let declared = candidate["products"]
                .as_array()
                .unwrap()
                .iter()
                .find(|p| p["path"] == relative)
                .context("missing packaged alias")?;
            ensure!(
                row["source"] == format!("signed-bundle:{name}") && declared["sha256"] == digest,
                "support alias differs from the verified signed candidate: {name}"
            );
        }
    }
    Ok(())
}
fn staged(root: &Path, args: &[&str], log: Option<&Path>) -> Result<(i32, Value)> {
    let mut stdout = tempfile::tempfile()?;
    let mut stderr = tempfile::tempfile()?;
    let mut command = Command::new(std::env::current_exe()?);
    command
        .current_dir(root)
        .args(args)
        .arg("--source-checkout")
        .arg(root)
        .stdout(stdout.try_clone()?);
    if log.is_some() {
        command.stderr(stderr.try_clone()?);
    }
    let code = build_process::run(&mut command)?;
    stdout.rewind()?;
    if let Some(path) = log {
        let mut output = tempfile::NamedTempFile::new_in(path.parent().unwrap())?;
        io::copy(&mut stdout, &mut output)?;
        stderr.rewind()?;
        io::copy(&mut stderr, &mut output)?;
        output.persist(path)?;
        stdout.rewind()?;
    }
    Ok((
        code,
        if code == 0 {
            serde_json::from_reader(stdout)?
        } else {
            Value::Null
        },
    ))
}

pub fn run(root: &Path, previous: Option<&str>) -> Result<i32> {
    let git = Command::new("git")
        .current_dir(root)
        .args(["rev-parse", "--show-toplevel"])
        .output()?;
    ensure!(
        git.status.success() && Path::new(std::str::from_utf8(&git.stdout)?.trim_end()) == root,
        "support build source must be the Git worktree top level"
    );
    let build = root.join("build");
    let dist = root.join("dist");
    ensure!(
        fs::symlink_metadata(&build)?.is_dir(),
        "redirected support build directory"
    );
    if !dist.try_exists()? {
        fs::create_dir(&dist)?;
    }
    ensure!(
        fs::symlink_metadata(&dist)?.is_dir(),
        "redirected support distribution directory"
    );
    let lock = File::options()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .custom_flags(libc::O_NOFOLLOW)
        .mode(0o600)
        .open(build.join(".mcu-support.lock"))?;
    lock.try_lock().context("another support build is active")?;
    // Product promotion takes an exclusive lock on this directory. Predecessors
    // publish in their own private staging directory, never in this directory.
    let generation = File::open(&build)?;
    generation
        .try_lock_shared()
        .context("product bundle is being promoted")?;
    let app = build.join(APP_NAME);
    ensure!(
        fs::symlink_metadata(&app)?.is_dir(),
        "redirected product bundle"
    );
    let manifest_path = app.join(inventory::MANIFEST);
    let raw = fs::read(&manifest_path)?;
    let m: Value = serde_json::from_slice(&raw)?;
    inventory::verify_manifest_products(&m)?;
    crate::macho::verify_signature(&app)?;
    inventory::verify(&app, &m["resources"], true)?;
    let selection = upgrade_inputs::select(root, previous)?;
    let log = build.join("e2e-support-build.log");
    let mut receipt = if previous.is_some() {
        let a: Value = serde_json::from_slice(&fs::read(root.join(RECEIPTS[0]))?)?;
        let b: Value = serde_json::from_slice(&fs::read(root.join(RECEIPTS[1]))?)?;
        ensure!(a == b, "support receipts disagree");
        check_products(root, &a, &m)?;
        invalidate(root)?;
        a
    } else {
        invalidate(root)?;
        let target = target(&m);
        let mut args = vec!["build-fixtures", "--stage"];
        if let Some(t) = target {
            args.extend(["--target", t]);
        }
        let (code, examples) = staged(root, &args, Some(&log))?;
        if code != 0 {
            eprintln!(
                "{}",
                json!({"outcome":"failed","phase":"Rust E2E support build","exit":code,"log":log})
            );
            return Ok(code);
        }
        for name in ["mcu-app", "mcu-browser-host", "mcu-browser-probe"] {
            unlink(&dist.join(name))?;
        }
        let mut products = vec![alias(
            root,
            &root.join("target/debug/mcu-dev"),
            "dist/mcu-dev",
            "guarded-rust-build:mcu-dev",
        )?];
        for name in ["mcu-server", "mcu-gateway", "mcu-substitution-guard"] {
            products.push(alias(
                root,
                &app.join("Contents/MacOS").join(name),
                &format!("dist/{name}"),
                &format!("signed-bundle:{name}"),
            )?);
        }
        products.extend_from_slice(
            examples
                .as_array()
                .context("invalid fixture build output")?,
        );
        let arch = if cfg!(target_arch = "aarch64") {
            "arm64"
        } else {
            "x86_64"
        };
        let (code, clipboard) = staged(root, &["stage-clipboard-fixture", "--arch", arch], None)?;
        if code != 0 {
            return Ok(code);
        }
        products.push(clipboard);
        json!({"version":1,"runtime":"rust","developmentOnly":true,"bundleBuildId":m["buildId"],"target":target.unwrap_or("native"),"products":products})
    };
    receipt["upgradeInputs"] = upgrade_inputs::prepare(root, selection, &m)?;
    if let Some(code) = build_process::cancellation() {
        return Ok(code);
    }
    ensure!(
        raw == fs::read(manifest_path)?,
        "Signed candidate changed during support preparation"
    );
    check_products(root, &receipt, &m)?;
    if let Some(code) = build_process::cancellation() {
        return Ok(code);
    }
    publish(root, &receipt)?;
    let upgrade = &receipt["upgradeInputs"];
    if previous.is_some() {
        println!("{}", json!({"outcome":"passed","upgradeInputs":upgrade}));
    } else {
        let summary = if upgrade["prepared"] == true {
            json!({"commit":upgrade["commit"],"reused":upgrade["reused"]})
        } else {
            json!({"skipped":upgrade["skipped"]})
        };
        println!(
            "{}",
            json!({"outcome":"passed","runtime":"rust","developmentOnly":true,"artifacts":receipt["products"].as_array().unwrap().len(),"upgradeInputs":summary,"manifest":root.join(RECEIPTS[0]),"log":log})
        );
    }
    Ok(0)
}
