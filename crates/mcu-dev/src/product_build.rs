//! Full build entry point. Only the product command belongs in the release timing receipt.
use crate::{build_process, build_targets::PRODUCTS, inventory, package::APP_NAME, provenance};
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeSet,
    env, fs,
    fs::File,
    io::{Read, Seek, SeekFrom, Write},
    os::unix::fs::OpenOptionsExt,
    path::{Path, PathBuf},
    process::Command,
    time::Instant,
};

const LOG: &str = "build-rust-app.log";
const RECEIPT: &str = "build-rust-app-phase.json";
const MANIFEST: &str = "Contents/Resources/rust-build-manifest.json";

fn slices(file: &Path) -> Result<Vec<String>> {
    ensure!(
        build_process::cancellation().is_none(),
        "product verification cancelled"
    );
    let output = Command::new("/usr/bin/timeout")
        .args(["-k", "2", "10", "/usr/bin/xcrun", "lipo", "-archs"])
        .arg(file)
        .output()?;
    ensure!(
        output.status.success(),
        "Cannot read Mach-O slices for {}: {}",
        file.display(),
        String::from_utf8_lossy(&output.stderr).trim()
    );
    let mut arches: Vec<_> = std::str::from_utf8(&output.stdout)?
        .split_whitespace()
        .map(str::to_owned)
        .collect();
    arches.sort();
    ensure!(
        !arches.is_empty() && arches.windows(2).all(|a| a[0] != a[1]),
        "Invalid Mach-O slices for {}",
        file.display()
    );
    Ok(arches)
}

// Older selected checkouts print no inventory hash. Their packager publishes one
// immutable receipt per build. A concurrent or missing generation is ambiguous.
fn generations(root: &Path) -> Result<BTreeSet<PathBuf>> {
    let dir = root.join("build");
    let mut paths = BTreeSet::new();
    if dir.try_exists()? {
        for item in fs::read_dir(dir)? {
            let path = item?.path();
            if path
                .file_name()
                .and_then(|s| s.to_str())
                .is_some_and(|s| s.starts_with("rust-build-") && s.ends_with(".json"))
            {
                paths.insert(path);
            }
        }
    }
    Ok(paths)
}

fn verify_generation(
    root: &Path,
    log: &Path,
    old: &BTreeSet<PathBuf>,
    files: &Value,
) -> Result<()> {
    let mut log = File::open(log)?;
    let end = log.metadata()?.len();
    log.seek(SeekFrom::Start(end.saturating_sub(65536)))?;
    let mut tail = Vec::new();
    log.read_to_end(&mut tail)?;
    let line = tail
        .split(|&b| b == b'\n')
        .rfind(|s| !s.is_empty())
        .context("no product builder result")?;
    let result: Value =
        serde_json::from_slice(line).context("invalid final product builder result")?;
    if let Some(hash) = result.get("phaseInventorySha256") {
        ensure!(
            hash.as_str() == Some(&provenance::sha256(&serde_json::to_vec(files)?)),
            "published bundle differs from the timed child"
        );
    } else {
        let current = generations(root)?;
        let mut new = current.difference(old);
        let path = new
            .next()
            .context("selected builder did not publish a generation receipt")?;
        ensure!(
            new.next().is_none(),
            "ambiguous concurrent product build receipts"
        );
        let generation: Value = serde_json::from_slice(&fs::read(path)?)?;
        ensure!(
            generation["ok"] == true
                && generation["candidate"] == result["candidate"]
                && generation["buildId"] == result["buildId"]
                && generation["universal"] == result["universal"]
                && generation.get("files") == Some(files),
            "published bundle differs from the timed child receipt"
        );
    }
    Ok(())
}

fn signed_outputs(
    root: &Path,
    before: &Value,
    log: &Path,
    old: &BTreeSet<PathBuf>,
) -> Result<Value> {
    let app = root.join("build").join(APP_NAME);
    let directory = File::open(app.parent().context("missing bundle parent")?)?;
    directory
        .try_lock_shared()
        .context("product bundle is being promoted")?;
    ensure!(
        build_process::cancellation().is_none(),
        "product verification cancelled"
    );
    let signature = Command::new("/usr/bin/timeout")
        .args([
            "-k",
            "2",
            "15",
            "/usr/bin/codesign",
            "--verify",
            "--deep",
            "--strict",
        ])
        .arg(&app)
        .output()?;
    ensure!(
        signature.status.success(),
        "invalid built app signature: {}",
        String::from_utf8_lossy(&signature.stderr).trim()
    );
    let manifest: Value = serde_json::from_slice(&fs::read(app.join(MANIFEST))?)?;
    ensure!(
        manifest["runtime"] == "rust"
            && manifest["buildId"].as_str().is_some_and(|s| !s.is_empty()),
        "Invalid Rust product manifest"
    );
    ensure!(
        manifest["source"]["commit"] == before["commit"]
            && manifest["source"]["dirty"] == before["dirty"],
        "Manifest source differs from build source"
    );
    if let Some(digest) = manifest["source"].get("digest") {
        ensure!(
            digest == &before["digest"],
            "Manifest source digest differs from build source"
        );
    }
    let declared = manifest["products"]
        .as_array()
        .context("missing native products")?;
    let resources = manifest["resources"]
        .as_array()
        .context("missing sealed resources")?;
    ensure!(
        declared.len() == PRODUCTS.len(),
        "unexpected number of native products"
    );
    let mut files = inventory::files(&app)?;
    verify_generation(root, log, old, &files)?;
    let rows = files.as_array_mut().context("invalid bundle file list")?;
    // The historical inventory walks sorted directory entries depth first.
    rows.sort_by_cached_key(|row| {
        row["path"]
            .as_str()
            .unwrap_or_default()
            .split('/')
            .map(|part| part.encode_utf16().collect::<Vec<_>>())
            .collect::<Vec<_>>()
    });
    let mut macho = Vec::new();
    let mut common = None;
    for f in rows.iter() {
        let path = f["path"].as_str().context("missing bundle path")?;
        let Some(product) = PRODUCTS.iter().find(|p| p.path == path) else {
            continue;
        };
        let declaration = declared
            .iter()
            .find(|p| p["path"] == path)
            .with_context(|| format!("missing native product {path}"))?;
        let resource = resources
            .iter()
            .find(|p| p["path"] == path)
            .with_context(|| format!("missing sealed native product {path}"))?;
        let matches = if product.role == "main-executable" {
            resource["sealedByBundle"] == true
                && declaration["sealedByBundle"] == true
                && declaration.get("sha256").is_none()
        } else {
            resource["sha256"] == f["sha256"]
                && declaration["sha256"] == f["sha256"]
                && declaration["sealedByBundle"] != true
        };
        ensure!(
            resource["role"] == product.role && matches,
            "Native product differs from bundle inventory: {path}"
        );
        let architectures = slices(&app.join(path))?;
        ensure!(
            common.get_or_insert_with(|| architectures.clone()) == &architectures,
            "Inconsistent shipped slices: {path}"
        );
        macho.push(json!({"path":path,"sha256":f["sha256"],"architectures":architectures}));
    }
    ensure!(
        macho.len() == PRODUCTS.len(),
        "Missing shipped Mach-O evidence"
    );
    let universal = env::var_os("MACOS_COMPUTER_USE_UNIVERSAL").as_deref() == Some("1".as_ref());
    let expected: &[&str] = if universal {
        &["arm64", "x86_64"]
    } else if cfg!(target_arch = "aarch64") {
        &["arm64"]
    } else {
        &["x86_64"]
    };
    ensure!(
        manifest["universal"] == universal
            && common.as_ref().is_some_and(|arches| arches == expected),
        "Shipped architectures differ from the requested build"
    );
    let hash = |role| {
        rows.iter()
            .find(|f| f["role"] == role)
            .map(|f| f["sha256"].clone())
            .context("missing signed output identity")
    };
    Ok(
        json!({"app":app,"buildId":manifest["buildId"],"candidateMainSha256":hash("main-executable")?,
        "candidateManifestSha256":hash("build-manifest")?,"architectures":common,"macho":macho,"files":files}),
    )
}

fn phase_directory(path: &Path) -> Result<PathBuf> {
    ensure!(
        fs::symlink_metadata(path)?.is_dir(),
        "Redirected product phase directory"
    );
    let home = env::var_os("HOME").context("HOME is missing")?;
    let sessions = Path::new(&home)
        .join("Library/Caches/mcu-vm/sessions")
        .canonicalize()?;
    let path = path.canonicalize()?;
    ensure!(
        path.parent() == Some(sessions.as_path()),
        "Product phase must belong to an existing guarded workflow session"
    );
    Ok(path)
}

fn publish(dir: &Path, mut receipt: Value) -> Result<()> {
    let mut log_hash = Sha256::new();
    let mut log = File::open(dir.join(LOG))?;
    let mut buffer = [0; 32768];
    let mut bytes = 0u64;
    loop {
        let n = log.read(&mut buffer)?;
        if n == 0 {
            break;
        }
        log_hash.update(&buffer[..n]);
        bytes += n as u64;
    }
    receipt["log"] = json!({"path":LOG,"bytes":bytes,"sha256":hex::encode(log_hash.finalize())});
    let mut raw = serde_json::to_vec_pretty(&receipt)?;
    raw.push(b'\n');
    let mut pending = tempfile::NamedTempFile::new_in(dir)?;
    pending.write_all(&raw)?;
    let path = dir.join(RECEIPT);
    pending.persist_noclobber(&path)?;
    println!(
        "{}",
        json!({"productBuildReceipt":path,"phaseSha256":provenance::sha256(&raw),"exitCode":receipt["exitCode"],"wallMs":receipt["wallMs"]})
    );
    Ok(())
}

fn product_phase(root: &Path, command: &mut Command, dir: &Path) -> Result<i32> {
    let dir = phase_directory(dir)?;
    let old = generations(root)?;
    let before = provenance::summary(root)?;
    let log = dir.join(LOG);
    let output = File::options()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&log)?;
    command
        .env("MCU_RECORD_PRODUCT_OUTPUT", "1")
        .stdout(output.try_clone()?)
        .stderr(output);
    println!(
        "{}",
        json!({"productBuildLog":log,"productBuildReceipt":dir.join(RECEIPT)})
    );
    let start = Instant::now();
    let status = build_process::run(command);
    let wall_ms = start.elapsed().as_secs_f64() * 1000.0;
    let code = status.as_ref().ok().copied();
    let mut receipt = json!({"version":1,"scope":"full_app_build_and_sign","profile":"release",
        "command":[Path::new(command.get_program()), "app","--source-checkout",root],"cwd":root,
        "wallMs":wall_ms,"exitCode":code,"source":before,"sourceState":if before["dirty"]==true {"dirty"} else {"clean_committed"}});
    if let Err(error) = &status {
        receipt["spawnFailure"] = json!(format!("{error:#}"));
    }
    let evidence = (|| -> Result<()> {
        let after = provenance::summary(root)?;
        receipt["sourceAfter"] = after.clone();
        if code == Some(0) {
            ensure!(after == before, "Source changed during product build phase");
            for (key, value) in signed_outputs(root, &before, &log, &old)?
                .as_object()
                .context("invalid signed evidence")?
            {
                receipt[key] = value.clone();
            }
        }
        Ok(())
    })();
    if let Err(error) = &evidence {
        receipt["evidenceError"] = json!(format!("{error:#}"));
    }
    if let Err(error) = publish(&dir, receipt) {
        eprintln!("Product build phase receipt failed: {error:#}");
        if !code.is_some_and(|c| c != 0) {
            return Err(error);
        }
    }
    let code = status?;
    if let Some(cancelled) = build_process::cancellation() {
        return Ok(cancelled);
    }
    if code == 0 {
        evidence?;
    }
    Ok(code)
}

pub fn run(root: &Path) -> Result<i32> {
    let product = root.join("scripts/mcu-dev");
    let support = root.join("scripts/build-e2e-support.ts");
    for path in [&product, &support] {
        ensure!(
            path.try_exists()?,
            "Production build support is missing: {}",
            path.display()
        );
    }
    build_process::install_signals()?;
    let mut command = Command::new(&product);
    command
        .current_dir(root)
        .args(["app", "--source-checkout"])
        .arg(root);
    let code = match env::var_os("MCU_PRODUCT_BUILD_PHASE_DIRECTORY").filter(|d| !d.is_empty()) {
        Some(dir) => product_phase(root, &mut command, Path::new(&dir))?,
        None => build_process::run(&mut command)?,
    };
    if code != 0 {
        return Ok(code);
    }
    let bun = env::var_os("npm_execpath")
        .map(PathBuf::from)
        .filter(|p| p.is_absolute() && p.file_name().is_some_and(|n| n == "bun"))
        .unwrap_or_else(|| PathBuf::from("bun"));
    build_process::run(
        Command::new(bun)
            .current_dir(root)
            .arg(support)
            .arg("--source-checkout")
            .arg(root),
    )
    .context("running E2E support preparation")
}
