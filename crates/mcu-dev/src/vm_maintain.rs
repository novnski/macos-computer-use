//! Plan Git worktree retirement and revalidate the approved digest under both owners.
use super::{build_process, provenance, selection, vm_lease::Lease, vm_storage};
use anyhow::{Context, Result, bail, ensure};
use serde::Serialize;
use serde_json::{Map, Value};
use std::{
    fs, io,
    os::{
        fd::AsRawFd,
        unix::{
            fs::{MetadataExt, OpenOptionsExt},
            process::CommandExt,
        },
    },
    path::{Path, PathBuf},
    process::Command,
    time::Duration,
};

const USAGE: &str =
    "usage: vm maintain --plan [--worktree <path>] | --retire <path> --approved-sha256 <digest>";
struct Options<'a> {
    worktree: Option<&'a str>,
    retire: Option<&'a str>,
    approval: Option<&'a str>,
}
fn options(args: &[String]) -> Result<Options<'_>> {
    let mut result = Options {
        worktree: None,
        retire: None,
        approval: None,
    };
    let mut preview = false;
    let mut tokens = args.iter().map(String::as_str);
    while let Some(flag) = tokens.next() {
        let slot = match flag {
            "--plan" => {
                preview = true;
                continue;
            }
            "--worktree" => &mut result.worktree,
            "--retire" => &mut result.retire,
            "--approved-sha256" => &mut result.approval,
            _ => bail!("Unknown maintenance option {flag}"),
        };
        ensure!(slot.is_none(), "Duplicate maintenance option {flag}");
        *slot = Some(
            tokens
                .next()
                .filter(|s| !s.is_empty() && !s.starts_with("--"))
                .context("Missing maintenance argument")?,
        );
    }
    ensure!(
        result.retire.is_none() || (!preview && result.worktree.is_none()),
        "Choose preview or retirement"
    );
    ensure!(
        result.approval.is_none() || result.worktree.is_some() || result.retire.is_some(),
        USAGE
    );
    Ok(result)
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Plan {
    version: u8,
    path: PathBuf,
    head: String,
    status: String,
    pinned: Vec<String>,
    disposable_files: Vec<String>,
    blockers: Vec<String>,
}
#[derive(Serialize)]
struct CheckedPlan {
    #[serde(flatten)]
    plan: Plan,
    digest: String,
}
/// Serialized directly so every listed plan keeps the property order its digest covers.
#[derive(Serialize)]
struct FullPreview {
    mode: &'static str,
    #[serde(flatten)]
    overview: Map<String, Value>,
    retirement: Vec<CheckedPlan>,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Receipt<'a> {
    outcome: &'static str,
    retired: &'a Path,
    approved_plan: &'a str,
}
fn git_text(root: &Path, args: &[&str]) -> Result<String> {
    Ok(String::from_utf8_lossy(&vm_storage::git(root, args)?).into_owned())
}
fn plan(registered: &[PathBuf], path: &Path) -> Result<CheckedPlan> {
    ensure!(
        registered.iter().any(|p| p == path),
        "Worktree is not registered to this repository"
    );
    ensure!(
        path.canonicalize()? == path && fs::symlink_metadata(path)?.is_dir(),
        "Redirected worktree refused"
    );
    let mut blockers = Vec::new();
    if registered.first().is_some_and(|p| p == path) {
        blockers.push("primary checkout is protected".to_owned());
    }
    let status = git_text(path, &["status", "--porcelain", "--untracked-files=all"])?;
    if !status.trim().is_empty() {
        blockers.push("tracked/untracked changes require preservation".into());
    }
    let ignored = git_text(
        path,
        &[
            "ls-files",
            "--others",
            "--ignored",
            "--exclude-standard",
            "--directory",
            "-z",
        ],
    )?;
    let (disposable_files, pinned): (Vec<_>, Vec<_>) = ignored
        .split('\0')
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .partition(|p| {
            p.starts_with("target/")
                || p.starts_with("node_modules/")
                || p.starts_with("build/swift-cache/")
                || p == ".DS_Store"
        });
    if !pinned.is_empty() {
        blockers.push("ignored evidence, produced artifacts or prepared environment requires preservation before retirement".into());
    }
    for name in ["artifacts", "research", "eval/.venv-osworld", "eval/vendor"] {
        let p = path.join(name);
        // Nothing can be linked below a missing entry or a regular file.
        let present = vm_storage::present(&p).with_context(|| format!("inspecting {name}"))?;
        if present && fs::symlink_metadata(p)?.is_symlink() {
            blockers.push(format!("pinned evidence/environment link: {name}"));
        }
    }
    let plan = Plan {
        version: 1,
        path: path.to_owned(),
        head: git_text(path, &["rev-parse", "HEAD"])?.trim().to_owned(),
        status,
        pinned,
        disposable_files,
        blockers,
    };
    // The declaration order above is part of the original JSON.stringify approval contract.
    let digest = provenance::sha256(&serde_json::to_vec(&plan)?);
    Ok(CheckedPlan { plan, digest })
}
fn retire(root: &Path, checked: &CheckedPlan, approval: Option<&str>) -> Result<()> {
    let target = &checked.plan.path;
    ensure!(
        checked.plan.blockers.is_empty(),
        "Worktree retirement blocked: {}",
        checked.plan.blockers.join("; ")
    );
    ensure!(
        approval == Some(checked.digest.as_str()),
        "Retirement approval plan changed or missing"
    );
    let lease = Lease::acquire("approved worktree retirement")?;
    ensure!(
        !vm_storage::inventory()?
            .iter()
            .any(|v| v["State"] == "running"),
        "Stop VMs before retirement"
    );
    let common = root.join(git_text(root, &["rev-parse", "--git-common-dir"])?.trim());
    let lock_path = common.join("mcu-build.lock");
    let lock = fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(&lock_path)?;
    ensure!(lock.metadata()?.is_file(), "Invalid compiler lock");
    match lock.try_lock() {
        Ok(()) => {}
        Err(fs::TryLockError::WouldBlock) => bail!("Build owner active; retirement refused"),
        Err(fs::TryLockError::Error(e)) => return Err(e.into()),
    }
    let current = plan(&vm_storage::worktrees(root)?, target)?;
    ensure!(
        current.plan.blockers.is_empty() && current.digest == checked.digest,
        "Retirement changed while acquiring build lock"
    );
    let held = lock.metadata()?;
    let named = fs::symlink_metadata(&lock_path)?;
    ensure!(
        (held.dev(), held.ino()) == (named.dev(), named.ino()),
        "Compiler lock changed during retirement"
    );
    lease.verify()?;
    let fd = lock.as_raw_fd();
    let mut cmd = Command::new("git");
    cmd.arg("-C")
        .arg(root)
        .args(["worktree", "remove", "--"])
        .arg(target)
        .env_remove("ANTHROPIC_API_KEY")
        .env("MCU_VM_LEASE", &lease.token);
    // The approved Git operation keeps the flock even if the supervisor exits first.
    unsafe {
        cmd.pre_exec(move || {
            if libc::fcntl(fd, libc::F_SETFD, 0) == -1 {
                return Err(std::io::Error::last_os_error());
            }
            Ok(())
        });
    }
    let out = build_process::capture(&mut cmd, Some(Duration::from_secs(60)))?;
    ensure!(
        out.code == 0 && !out.exceeded,
        "Git worktree retirement failed: {}",
        String::from_utf8_lossy(&out.stderr).trim()
    );
    // Report success only after reading the removal back while both owners are still held.
    ensure!(
        matches!(fs::symlink_metadata(target), Err(e) if e.kind() == io::ErrorKind::NotFound)
            && !vm_storage::worktrees(root)?.iter().any(|p| p == target),
        "Git reported success but the worktree is still present or registered"
    );
    // One compact line in the original property order.
    println!(
        "{}",
        serde_json::to_string(&Receipt {
            outcome: "passed",
            retired: target,
            approved_plan: &checked.digest,
        })?
    );
    Ok(())
}
pub(super) fn run(root: &Path, version: &str, args: &[String]) -> Result<()> {
    let opts = options(args)?;
    let paths = vm_storage::worktrees(root)?;
    if let Some(target) = opts.retire.or(opts.worktree) {
        let checked = plan(&paths, &selection::absolute_path(target)?)?;
        if opts.retire.is_some() {
            return retire(root, &checked, opts.approval);
        }
        println!("{}", serde_json::to_string_pretty(&checked)?);
    } else {
        let Value::Object(overview) = vm_storage::overview(root, version, &paths)? else {
            bail!("VM storage overview is not an object");
        };
        let retirement = paths
            .iter()
            .map(|p| plan(&paths, p))
            .collect::<Result<Vec<_>>>()?;
        let preview = FullPreview {
            mode: "preview-only",
            overview,
            retirement,
        };
        println!("{}", serde_json::to_string_pretty(&preview)?);
    }
    Ok(())
}
