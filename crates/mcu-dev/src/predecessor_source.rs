//! Reproduce the exact allowed Git patch without touching the checkout or its index.
use crate::provenance::sha256;
use anyhow::{Result, ensure};
use std::{fs, os::unix::fs::PermissionsExt, path::Path, process::Command};

pub(super) fn guard_patch(root: &Path, commit: &str) -> Result<(bool, String)> {
    let path = "scripts/cargo.py";
    let old = Command::new("git")
        .current_dir(root)
        .args(["show", &format!("{commit}:{path}")])
        .output()?;
    let file = root.join(path);
    if old.status.success() && old.stdout == fs::read(&file)? {
        return Ok((false, sha256(b"")));
    }
    // A guard exactly matching an already-committed blob need not write into the user's repository.
    let tmp = tempfile::Builder::new()
        .prefix("guard-diff-")
        .tempdir_in(root.join("build"))?;
    let objects = tmp.path().join("objects");
    fs::create_dir(&objects)?;
    let location = Command::new("git")
        .current_dir(root)
        .args([
            "rev-parse",
            "--path-format=absolute",
            "--git-path",
            "objects",
        ])
        .output()?;
    ensure!(location.status.success(), "missing Git object directory");
    let alternates = String::from_utf8(location.stdout)?;
    let git = |args: &[&str]| -> Result<Vec<u8>> {
        let out = Command::new("git")
            .current_dir(root)
            .args(args)
            .env("GIT_INDEX_FILE", tmp.path().join("index"))
            .env("GIT_OBJECT_DIRECTORY", &objects)
            .env("GIT_ALTERNATE_OBJECT_DIRECTORIES", alternates.trim_end())
            .output()?;
        ensure!(
            out.status.success(),
            "git {}: {}",
            args[0],
            String::from_utf8_lossy(&out.stderr)
        );
        Ok(out.stdout)
    };
    git(&["read-tree", commit])?;
    let oid = String::from_utf8(git(&["hash-object", "-w", "--", path])?)?;
    let mode = if fs::metadata(&file)?.permissions().mode() & 0o111 != 0 {
        "100755"
    } else {
        "100644"
    };
    git(&[
        "update-index",
        "--add",
        "--cacheinfo",
        &format!("{mode},{},{path}", oid.trim()),
    ])?;
    let patch = git(&["diff", "--cached", commit, "--", "."])?;
    Ok((true, sha256(&patch)))
}
