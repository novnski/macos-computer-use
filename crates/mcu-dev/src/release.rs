//! Local test packaging of an existing signed bundle. The bundle becomes a DMG, a native npm
//! package and a Homebrew cask, and each channel is checked against the candidate. Nothing is
//! built, notarized or published.
//!
//!   mcu-dev release --skip-build --test-package --candidate APP [--out DIR]
//!
//! This is the `--test-package` mode of `bun scripts/release.ts`, which sends it here. It accepts
//! a native or dirty build and its result always says `distributable: false`. Every other
//! release stays with `scripts/release-rust.ts`, and this command refuses it.
mod channels;
mod tools;

use std::{
    env, fs,
    os::unix::fs::MetadataExt,
    path::{Component, Path, PathBuf},
};

use anyhow::{Context, Result, bail, ensure};
use chrono::Utc;
use serde::Serialize;
use serde_json::{Value, json};

use super::{inventory, package::APP_NAME};
use tools::{LOCAL, copy_tree, rust_runtime, signature, tool};

/// Every option of `scripts/release.ts`, so that a known one gets its own refusal.
const OPTIONS: [&str; 6] = [
    "--skip-build",
    "--notarize",
    "--require-notarization",
    "--out",
    "--test-package",
    "--candidate",
];

#[derive(Serialize)]
struct Stage {
    name: &'static str,
    ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    detail: Option<Value>,
}

#[derive(Serialize)]
struct Homebrew {
    mode: &'static str,
    #[serde(rename = "installedAppManagedBy")]
    managed_by: &'static str,
    #[serde(rename = "brewUninstallRemovesInstalledApp")]
    uninstall_removes_app: bool,
    #[serde(rename = "automatedInstallUpgradeVerified")]
    upgrade_verified: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Report<'a> {
    ok: bool,
    runtime: &'static str,
    notarized: bool,
    distributable: bool,
    test_package: bool,
    local_signed_artifacts: bool,
    vm_runtime_acceptance: &'static str,
    homebrew: Homebrew,
    app: &'a Path,
    dmg: &'a Path,
    stages: &'a [Stage],
    error: Option<&'a str>,
}

struct Plan {
    root: PathBuf,
    version: String,
    out: PathBuf,
    artifact: PathBuf,
    candidate: PathBuf,
    app: PathBuf,
    dmg: PathBuf,
}

fn json_file(path: &Path, value: &impl Serialize) -> Result<()> {
    let mut bytes = serde_json::to_vec_pretty(value)?;
    bytes.push(b'\n');
    fs::write(path, bytes).with_context(|| format!("writing {}", path.display()))
}

/// Every directory that `create_dir_all(path)` walks through, last the one it makes: each existing
/// component resolved through its links, a missing one taken by name, and `..` stepping back from
/// what was resolved, as the kernel does. A link that cannot be resolved is refused.
fn physical(path: &Path) -> Result<Vec<PathBuf>> {
    let mut resolved = PathBuf::from("/");
    let mut steps = Vec::new();
    for component in env::current_dir()?.join(path).components() {
        match component {
            Component::Normal(name) => {
                let next = resolved.join(name);
                resolved = if fs::symlink_metadata(&next).is_ok() {
                    fs::canonicalize(&next)
                        .with_context(|| format!("cannot resolve {}", next.display()))?
                } else {
                    next
                };
                steps.push(resolved.clone());
            }
            Component::ParentDir => {
                resolved.pop();
            }
            Component::RootDir | Component::CurDir | Component::Prefix(_) => {}
        }
    }
    steps.push(resolved);
    Ok(steps)
}

/// Whether resolved `inner` is resolved `outer` or below it: by name, or by the identity of an
/// existing directory, so another spelling of the same directory is caught too.
fn within(inner: &Path, outer: &Path) -> bool {
    inner.starts_with(outer)
        || fs::metadata(outer).is_ok_and(|outer| {
            inner
                .ancestors()
                .filter_map(|directory| fs::metadata(directory).ok())
                .any(|directory| directory.dev() == outer.dev() && directory.ino() == outer.ino())
        })
}

/// Copies the candidate and holds the copy to the manifest it carries. The candidate itself is
/// never changed. Returns the manifest.
fn staged_bundle(plan: &Plan) -> Result<Value> {
    let root = plan.root.as_path();
    fs::create_dir_all(plan.out.join("image"))?;
    copy_tree(&plan.candidate, &plan.app)?;
    signature(root, &plan.app)?;
    let manifest: Value = serde_json::from_slice(&fs::read(plan.app.join(inventory::MANIFEST))?)?;
    ensure!(
        manifest["runtime"] == "rust",
        "Candidate is not a Rust bundle"
    );
    inventory::verify_manifest_products(&manifest)?;
    if let Err(problems) = inventory::verify(&plan.app, &manifest["resources"], true) {
        eprintln!("{problems:#}");
        bail!("Candidate package is incomplete");
    }
    ensure!(
        manifest["packageVersion"] == plan.version.as_str(),
        "Candidate version differs"
    );
    rust_runtime(root, &plan.app)?;
    Ok(manifest)
}

fn package(plan: &Plan, stages: &mut Vec<Stage>, mounted: &mut Option<PathBuf>) -> Result<()> {
    let mut passed = |name, detail| {
        stages.push(Stage {
            name,
            ok: true,
            detail,
        })
    };
    let manifest = staged_bundle(plan)?;
    passed("signed Rust bundle", Some(manifest.clone()));
    channels::disk_image(plan)?;
    channels::verify_disk_image(plan, mounted)?;
    passed("mounted DMG verification", None);
    let detail = channels::cask_and_npm(plan, &manifest)?;
    passed("native npm package and Homebrew cask", Some(detail));
    Ok(())
}

/// Refuses in the order `scripts/release-rust.ts` does, with its words, and like it creates the
/// output directories before the last two refusals. One refusal is added before anything is
/// created: an output or artifact directory that overlaps the candidate.
fn plan(root: &Path, args: &[String]) -> Result<Plan> {
    for arg in args.iter().filter(|arg| arg.starts_with("--")) {
        ensure!(OPTIONS.contains(&arg.as_str()), "Unknown option {arg}");
    }
    let has = |flag: &str| args.iter().any(|arg| arg == flag);
    ensure!(
        has("--test-package"),
        "mcu-dev release packages only --test-package; bun scripts/release.ts runs every other release"
    );
    let value = |flag: &str| -> Result<Option<PathBuf>> {
        let Some(index) = args.iter().position(|arg| arg == flag) else {
            return Ok(None);
        };
        let value = args
            .get(index + 1)
            .with_context(|| format!("{flag} requires a path"))?;
        Ok(Some(env::current_dir()?.join(value)))
    };
    let package: Value = serde_json::from_slice(&fs::read(root.join("package.json"))?)?;
    let version = package["version"]
        .as_str()
        .context("package.json has no version")?
        .to_owned();
    let stamp = Utc::now().format("%Y-%m-%dT%H-%M-%S-%3fZ").to_string();
    let out = value("--out")?
        .unwrap_or_else(|| root.join(format!("build/release-rust/{version}-{stamp}")));
    let artifact = root.join(format!("artifacts/release-rust-{stamp}"));
    // An explicit --out must not mix this generation into an earlier one.
    let occupied = fs::read_dir(&out).is_ok_and(|mut entries| entries.next().is_some());
    ensure!(!occupied, "Release output is not empty: {}", out.display());
    // Creating either directory, or copying the candidate, inside the candidate would change the
    // signed input. Refused before anything is created, whatever the other options say.
    let named = args.iter().position(|arg| arg == "--candidate");
    if let Some(path) = named.and_then(|index| args.get(index + 1)) {
        let candidate = env::current_dir()?.join(path);
        let source = physical(&candidate)?.pop().unwrap_or_default();
        for (what, target) in [
            ("Release output", &out),
            ("Release artifact directory", &artifact),
        ] {
            // A missing directory on the way, such as `CANDIDATE/missing/../../elsewhere`, would
            // be created inside the candidate even though the target is outside it.
            let steps = physical(target)?;
            let written = steps.last().cloned().unwrap_or_default();
            ensure!(
                !steps.iter().any(|step| within(step, &source)) && !within(&source, &written),
                "{what} overlaps the candidate: {} and {}",
                target.display(),
                candidate.display()
            );
        }
    }
    fs::create_dir_all(&out)?;
    fs::create_dir_all(&artifact)?;
    let Some(candidate) = value("--candidate")?.filter(|_| has("--skip-build")) else {
        bail!("--test-package requires --candidate and --skip-build");
    };
    // Refused on the words alone: no identity or profile is ever looked up here.
    ensure!(
        !has("--notarize") && !has("--require-notarization"),
        "A test package is never notarized"
    );
    Ok(Plan {
        app: out.join("image").join(APP_NAME),
        dmg: out.join(format!("macOS-Computer-Use-{version}.dmg")),
        root: root.to_owned(),
        version,
        out,
        artifact,
        candidate,
    })
}

/// Returns the process exit code: the report is written whether packaging passed or failed.
pub fn run(root: &Path, args: &[String]) -> Result<i32> {
    let plan = plan(root, args)?;
    let mut stages = Vec::new();
    let mut mounted = None;
    let failed = package(&plan, &mut stages, &mut mounted)
        .err()
        .map(|error| format!("{error:#}"));
    if let Some(failure) = &failed {
        stages.push(Stage {
            name: "packaging",
            ok: false,
            detail: Some(json!(failure)),
        });
    }
    if let Some(mountpoint) = mounted.as_deref().and_then(Path::to_str) {
        let _ = tool(&plan.root, &["hdiutil", "detach", mountpoint], LOCAL);
    }
    let ok = failed.is_none();
    let report = Report {
        ok,
        runtime: "rust",
        notarized: false,
        distributable: false,
        test_package: true,
        local_signed_artifacts: ok,
        vm_runtime_acceptance: "not_run_by_packager",
        homebrew: Homebrew {
            mode: "stage_only",
            managed_by: "native mcu install",
            uninstall_removes_app: false,
            upgrade_verified: false,
        },
        app: &plan.app,
        dmg: &plan.dmg,
        stages: &stages,
        error: failed.as_deref(),
    };
    let result = plan.artifact.join("result.json");
    json_file(&plan.out.join("release.json"), &report)?;
    json_file(&result, &report)?;
    println!(
        "{{\"ok\":{ok},\"report\":{},\"out\":{}}}",
        serde_json::to_string(&result)?,
        serde_json::to_string(&plan.out)?
    );
    Ok(i32::from(!ok))
}
