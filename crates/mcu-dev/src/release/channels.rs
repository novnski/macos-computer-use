//! The three channels made from the staged bundle: disk image, Homebrew cask and npm package.
//! The disk image and the npm package are unpacked again and held to the bundle.
use std::{
    env, fs,
    os::unix::fs::symlink,
    path::{Path, PathBuf},
    process::Command,
};

use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};

use super::{
    Plan, json_file,
    tools::{
        LOCAL, copy_tree, packager_order, rust_runtime, same_payload, signature, tail, text, tool,
    },
};
use crate::{build_process, inventory, package::APP_NAME, provenance::sha256};

fn template(plan: &Plan, path: &str) -> Result<String> {
    fs::read_to_string(plan.root.join(path)).with_context(|| path.to_owned())
}

pub(super) fn disk_image(plan: &Plan) -> Result<()> {
    let image = plan.out.join("image");
    symlink("/Applications", image.join("Applications"))?;
    fs::write(
        image.join("README.txt"),
        template(plan, "packaging/dmg/README.txt")?.replace("{{VERSION}}", &plan.version),
    )?;
    tool(
        &plan.root,
        &[
            "hdiutil",
            "create",
            "-volname",
            "macOS Computer Use",
            "-srcfolder",
            text(&image)?,
            "-format",
            "UDZO",
            "-ov",
            text(&plan.dmg)?,
        ],
        LOCAL,
    )
    .map(drop)
}

/// Mounts the image read-only inside the output directory. `mounted` tells the caller what to
/// detach if a check fails here.
pub(super) fn verify_disk_image(plan: &Plan, mounted: &mut Option<PathBuf>) -> Result<()> {
    let root = plan.root.as_path();
    tool(root, &["hdiutil", "verify", text(&plan.dmg)?], LOCAL)?;
    let mountpoint = plan.out.join("mounted");
    fs::create_dir_all(&mountpoint)?;
    tool(
        root,
        &[
            "hdiutil",
            "attach",
            "-readonly",
            "-nobrowse",
            "-mountpoint",
            text(&mountpoint)?,
            text(&plan.dmg)?,
        ],
        LOCAL,
    )?;
    *mounted = Some(mountpoint.clone());
    let shipped = mountpoint.join(APP_NAME);
    signature(root, &shipped)?;
    rust_runtime(root, &shipped)?;
    same_payload(
        &plan.app,
        &shipped,
        "DMG payload differs from the candidate",
    )?;
    tool(root, &["hdiutil", "detach", text(&mountpoint)?], LOCAL)?;
    *mounted = None;
    Ok(())
}

/// `npm pack` in the staged package, as a publish would run it. Its JSON report is kept as it
/// was printed and names the tarball.
fn npm_pack(plan: &Plan, staged: &Path) -> Result<PathBuf> {
    let output = build_process::capture(
        Command::new("npm")
            .args(["pack", "--json", "--pack-destination"])
            .arg(&plan.out)
            .current_dir(staged),
        LOCAL,
    )
    .context("npm pack could not run")?;
    ensure!(!output.exceeded, "npm pack produced too much output");
    if output.code != 0 {
        bail!("{}", tail(&String::from_utf8_lossy(&output.stderr), 1500));
    }
    fs::write(plan.artifact.join("npm-pack.json"), &output.stdout)?;
    let report: Value =
        serde_json::from_slice(&output.stdout).context("npm pack printed no JSON")?;
    let filename = report[0]["filename"]
        .as_str()
        .context("npm pack named no tarball")?;
    Ok(plan.out.join(filename))
}

fn names(directory: &Path) -> Result<Vec<String>> {
    let mut names = fs::read_dir(directory)?
        .map(|entry| Ok(entry?.file_name().to_string_lossy().into_owned()))
        .collect::<Result<Vec<_>>>()?;
    names.sort();
    Ok(names)
}

fn npm_package(plan: &Plan) -> Result<PathBuf> {
    let root = plan.root.as_path();
    let staged = plan.out.join("npm/macos-computer-use");
    fs::create_dir_all(staged.join("app"))?;
    copy_tree(&plan.app, &staged.join("app").join(APP_NAME))?;
    fs::copy(
        root.join("packaging/npm/README.md"),
        staged.join("README.md"),
    )?;
    fs::write(
        staged.join("package.json"),
        template(plan, "packaging/npm/package.json")?.replacen("{{VERSION}}", &plan.version, 1),
    )?;
    let tarball = npm_pack(plan, &staged)?;
    let extracted = plan.out.join("npm-extracted");
    fs::create_dir(&extracted)?;
    tool(
        root,
        &[
            "/usr/bin/tar",
            "-xzf",
            text(&tarball)?,
            "-C",
            text(&extracted)?,
        ],
        LOCAL,
    )?;
    let unpacked = extracted.join("package");
    ensure!(
        names(&unpacked)? == ["README.md", "app", "package.json"],
        "npm package has unexpected entries"
    );
    ensure!(
        names(&unpacked.join("app"))? == [APP_NAME],
        "npm package has unexpected apps"
    );
    for file in ["README.md", "package.json"] {
        ensure!(
            fs::read(unpacked.join(file))? == fs::read(staged.join(file))?,
            "npm changed {file}"
        );
    }
    let delivered = unpacked.join("app").join(APP_NAME);
    signature(root, &delivered)?;
    same_payload(
        &plan.app,
        &delivered,
        "npm payload differs from the candidate",
    )?;
    fs::remove_dir_all(&extracted)?;
    Ok(tarball)
}

/// Writes the cask for the finished image, packs and checks the npm package, and records both
/// in the inventory. Returns the stage detail.
pub(super) fn cask_and_npm(plan: &Plan, manifest: &Value) -> Result<Value> {
    let hash = sha256(&fs::read(&plan.dmg)?);
    let url = env::var("MACOS_COMPUTER_USE_RELEASE_URL").map_or_else(
        |_| {
            format!(
                "https://example.invalid/macOS-Computer-Use-{}.dmg",
                plan.version
            )
        },
        |url| url.replace("{{VERSION}}", &plan.version),
    );
    let cask = plan.out.join("Casks/macos-computer-use.rb");
    fs::create_dir_all(plan.out.join("Casks"))?;
    fs::write(
        &cask,
        template(plan, "packaging/homebrew/macos-computer-use.rb.template")?
            .replace("{{VERSION}}", &plan.version)
            .replace("{{SHA256}}", &hash)
            .replace("{{URL}}", &url),
    )?;
    tool(&plan.root, &["ruby", "-c", text(&cask)?], LOCAL)?;
    let tarball = npm_package(plan)?;
    let inventory = json!({
        "version": 1,
        "buildId": manifest["buildId"],
        "source": manifest["source"],
        "channels": {"dmg": "equal", "npm": "equal"},
        "files": packager_order(inventory::files(&plan.app)?),
        "dmg": {"path": plan.dmg, "sha256": hash},
        "npm": {"path": tarball, "sha256": sha256(&fs::read(&tarball)?)},
    });
    for directory in [&plan.out, &plan.artifact] {
        json_file(&directory.join("package-inventory.json"), &inventory)?;
    }
    Ok(json!({
        "hash": hash, "url": url, "notarized": false,
        "homebrewMode": "stage_only", "automatedHomebrewInstallUpgradeVerified": false,
    }))
}
