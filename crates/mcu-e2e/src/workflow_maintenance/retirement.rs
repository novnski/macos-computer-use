//! Protected worktree retirement in a synthetic repository. Refusals must leave
//! the checkout, its evidence and its Git registration exactly as they were.
use super::{Suite, matches, text};
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::{
    env, fs, io,
    os::{fd::AsRawFd, unix::fs::PermissionsExt},
    path::{Path, PathBuf},
};

// Inventory answers with one stopped guest. Any attempt to start or manage a VM
// from this storage scenario exits 99.
const INVENTORY_ONLY_TART: &str = "#!/bin/sh\nif [ \"$1\" != list ]; then exit 99; fi\nprintf '[{\"Name\":\"mcu-macos-27\",\"State\":\"stopped\"}]\\n'\n";

fn blocked(plan: &Value, pattern: &str) -> Result<bool> {
    for blocker in blockers(plan)? {
        if matches(pattern, blocker.as_str().unwrap_or_default())? {
            return Ok(true);
        }
    }
    Ok(false)
}

fn blockers(plan: &Value) -> Result<&Vec<Value>> {
    plan["blockers"]
        .as_array()
        .context("maintenance plan has no blockers")
}

fn digest(plan: &Value) -> Result<&str> {
    plan["digest"]
        .as_str()
        .context("maintenance plan has no approval digest")
}

/// Take the Cargo queue lock as an independent owner, as a live compiler would.
/// The open file is the ownership; dropping it releases the lock.
fn build_lock(path: &Path) -> Result<Option<fs::File>> {
    let file = fs::OpenOptions::new()
        .read(true)
        .append(true)
        .create(true)
        .open(path)?;
    if unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } == 0 {
        return Ok(Some(file));
    }
    let error = io::Error::last_os_error();
    ensure!(
        error.raw_os_error() == Some(libc::EWOULDBLOCK),
        "locking {}: {error}",
        path.display()
    );
    Ok(None)
}

fn registered(suite: &Suite, checkout: &Path) -> Result<bool> {
    let listing = suite.git(&["worktree", "list", "--porcelain"])?;
    Ok(listing
        .lines()
        .filter_map(|line| line.strip_prefix("worktree "))
        .any(|path| Path::new(path) == checkout))
}

fn lease() -> Result<PathBuf> {
    Ok(PathBuf::from(env::var_os("HOME").context("HOME is unset")?)
        .join("Library/Caches/mcu-vm/workflow.lock"))
}

pub(super) fn verify(suite: &mut Suite) -> Result<()> {
    let root = text(&suite.fixture)?;
    let primary = suite.plan(&["maintain", "--plan", "--worktree", &root])?;
    ensure!(
        blocked(&primary, "primary")?,
        "the primary checkout is not protected"
    );

    let checkout = suite.sandbox.join("feature checkout");
    let path = text(&checkout)?;
    suite.git(&["worktree", "add", "-b", "feature", &path])?;
    fs::create_dir(checkout.join("artifacts"))?;
    let evidence = checkout.join("artifacts/unique.log");
    fs::write(&evidence, "unique evidence")?;
    let pinned = suite.plan(&["maintain", "--plan", "--worktree", &path])?;
    ensure!(
        blocked(&pinned, "evidence|ignored")?,
        "ignored evidence did not block retirement"
    );
    let stale = digest(&pinned)?.to_owned();
    suite.cli(
        &["maintain", "--retire", &path, "--approved-sha256", &stale],
        Some("retirement blocked"),
        &[],
    )?;
    ensure!(
        fs::read(&evidence)? == b"unique evidence",
        "a blocked retirement changed unique evidence"
    );
    ensure!(
        registered(suite, &checkout)?,
        "a blocked retirement dropped the Git registration"
    );

    fs::remove_dir_all(checkout.join("artifacts"))?;
    fs::write(checkout.join(".env"), "PLACEHOLDER=not-a-secret\n")?;
    let secret = suite.plan(&["maintain", "--plan", "--worktree", &path])?;
    ensure!(
        !blockers(&secret)?.is_empty(),
        "an environment file did not block retirement"
    );
    fs::remove_file(checkout.join(".env"))?;
    let ready = suite.plan(&["maintain", "--plan", "--worktree", &path])?;
    ensure!(
        blockers(&ready)?.is_empty(),
        "a clean checkout is still blocked: {}",
        ready["blockers"]
    );
    let approved = digest(&ready)?.to_owned();
    suite.cli(
        &["maintain", "--retire", &path, "--approved-sha256", "bad"],
        Some("approval.*changed|plan.*changed"),
        &[],
    )?;
    ensure!(
        checkout.join("README.md").is_file() && registered(suite, &checkout)?,
        "a stale approval changed the checkout"
    );

    let bin = suite.sandbox.join("bin");
    fs::create_dir(&bin)?;
    fs::write(bin.join("tart"), INVENTORY_ONLY_TART)?;
    fs::set_permissions(bin.join("tart"), fs::Permissions::from_mode(0o755))?;
    let stubbed = [("PATH", suite.search_path(&bin)?)];
    let retire = [
        "maintain",
        "--retire",
        &path,
        "--approved-sha256",
        &approved,
    ];
    let lock = suite.fixture.join(".git/mcu-build.lock");
    let owner = build_lock(&lock)?.context("the fixture's build lock was already owned")?;
    let refused = suite.cli(&retire, Some("Build owner active"), &stubbed);
    drop(owner);
    refused?;
    ensure!(
        checkout.join("README.md").is_file(),
        "retirement ran while a build owner was active"
    );
    ensure!(
        registered(suite, &checkout)? && !lease()?.try_exists()?,
        "a refused retirement dropped the registration or kept the VM lease"
    );

    suite.cli(&retire, None, &stubbed)?;
    ensure!(
        !checkout.join("README.md").try_exists()?,
        "the approved retirement left the checkout's files"
    );
    let branch = suite.git(&["branch", "--list", "feature"])?;
    let observed = json!({
        "checkoutExists": fs::symlink_metadata(&checkout).is_ok(),
        "registered": registered(suite, &checkout)?,
        "branchSurvives": branch.split_whitespace().any(|name| name == "feature"),
        "buildLockFree": build_lock(&lock)?.is_some(),
        "vmLeaseHeld": lease()?.try_exists()?,
    });
    suite.readback("approved-retirement", observed.clone());
    ensure!(
        observed
            == json!({
                "checkoutExists": false,
                "registered": false,
                "branchSurvives": true,
                "buildLockFree": true,
                "vmLeaseHeld": false,
            }),
        "approved retirement left unexpected state: {observed}"
    );
    Ok(())
}
