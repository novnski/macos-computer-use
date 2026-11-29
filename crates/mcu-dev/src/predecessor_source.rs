//! Inspect and build the selected revision from the same controlled worktree.
use crate::provenance;
use anyhow::{Context, Result, ensure};
use serde_json::Value;
use std::{fs, path::Path, process::Command};

pub(super) fn with_checkout<T>(
    root: &Path,
    commit: &str,
    copy_guard: bool,
    work: impl FnOnce(&Path, bool, &Value) -> Result<T>,
) -> Result<T> {
    let mut temp = tempfile::Builder::new();
    temp.prefix("previous-source-");
    let tmp = if copy_guard {
        temp.tempdir_in(root.join("build"))?
    } else {
        temp.tempdir()?
    };
    let checkout = tmp.path().join("source");
    let git = |args: &[&str]| -> Result<()> {
        let out = Command::new("git").current_dir(root).args(args).output()?;
        ensure!(
            out.status.success(),
            "git worktree: {}",
            String::from_utf8_lossy(&out.stderr).trim()
        );
        Ok(())
    };
    let name = checkout
        .to_str()
        .context("invalid predecessor checkout path")?;
    git(&[
        "-c",
        "core.hooksPath=/dev/null",
        "worktree",
        "add",
        "--detach",
        name,
        commit,
    ])?;
    let result = (|| -> Result<T> {
        let before = provenance::source(&checkout)?;
        ensure!(
            before["commit"] == commit && before["dirty"] == false,
            "new predecessor checkout is not pristine"
        );
        let guard = "scripts/cargo.py";
        let copied = if copy_guard {
            let bytes = fs::read(root.join(guard))?;
            let changed = match fs::read(checkout.join(guard)) {
                Ok(pinned) => pinned != bytes,
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => true,
                Err(e) => return Err(e.into()),
            };
            if changed {
                fs::copy(root.join(guard), checkout.join(guard))?;
            }
            changed
        } else {
            false
        };
        let expected = if copied {
            provenance::source(&checkout)?
        } else {
            before
        };
        ensure!(
            expected["dirty"] == copied,
            "unexpected predecessor worktree state"
        );
        work(&checkout, copied, &expected)
    })();
    git(&["worktree", "remove", "--force", name]).context("removing owned predecessor worktree")?;
    result
}
