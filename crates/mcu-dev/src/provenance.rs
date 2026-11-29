use std::fs;
use std::io;
use std::os::unix::fs::MetadataExt;
use std::path::Path;
use std::process::Command;

use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

pub fn sha256(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

fn git(root: &Path, args: &[&str]) -> Result<String> {
    let output = Command::new("git")
        .env_remove("ANTHROPIC_API_KEY")
        .args(args)
        .current_dir(root)
        .output()
        .with_context(|| format!("run git {} in {}", args[0], root.display()))?;
    ensure!(
        output.status.success(),
        "git {} failed ({}): {}",
        args[0],
        output.status,
        String::from_utf8_lossy(&output.stderr).trim_end()
    );
    Ok(String::from_utf8_lossy(&output.stdout).into_owned())
}

/// Resolve the user expression before peeling. In REV:path syntax, a suffix appended
/// directly to the expression could be interpreted as part of a literal path.
pub(super) fn comparison_commit(root: &Path, revision: &str) -> Result<String> {
    let object = git(
        root,
        &["rev-parse", "--verify", "--end-of-options", revision],
    )?;
    let peeled = format!("{}^{{commit}}", object.trim());
    Ok(git(
        root,
        &["rev-parse", "--verify", "--end-of-options", &peeled],
    )?
    .trim()
    .to_owned())
}

fn file_identity(path: &Path) -> io::Result<(u32, String)> {
    let deleted = |mode| (mode, String::from("deleted"));
    let metadata = match fs::symlink_metadata(path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(deleted(0)),
        Err(error) => return Err(error),
    };
    let mode = metadata.mode();
    let hash = if metadata.is_symlink() {
        fs::read_link(path)
            .map(|target| sha256(format!("link:{}", target.to_string_lossy()).as_bytes()))
    } else {
        fs::read(path).map(|bytes| sha256(&bytes))
    };
    match hash {
        Ok(hash) => Ok((mode, hash)),
        // lstat may succeed immediately before the file disappears.
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(deleted(mode)),
        Err(error) => Err(error),
    }
}

fn source_digest(root: &Path, mut record: impl FnMut(&str, u32, &str)) -> Result<String> {
    let listing = git(
        root,
        &[
            "ls-files",
            "-z",
            "--cached",
            "--others",
            "--exclude-standard",
        ],
    )?;
    let mut names: Vec<_> = listing
        .split('\0')
        .filter(|name| !name.is_empty())
        .collect();
    // Receipts from the Bun workflow use JavaScript's default UTF-16 code-unit order.
    names.sort_unstable_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
    names.dedup();
    let mut hash = Sha256::new();
    for name in names {
        let (mode, digest) =
            file_identity(&root.join(name)).with_context(|| format!("read source input {name}"))?;
        hash.update(serde_json::to_vec(&(name, mode, &digest))?);
        record(name, mode, &digest);
    }
    Ok(hex::encode(hash.finalize()))
}

pub fn snapshot(root: &Path) -> Result<Value> {
    let mut files = Vec::new();
    let digest = source_digest(root, |path, mode, hash| {
        files.push(json!({"path": path, "mode": mode, "sha256": hash}));
    })?;
    let mut observation = observation(root, digest)?;
    observation["files"] = Value::Array(files);
    Ok(observation)
}

pub(super) fn summary(root: &Path) -> Result<Value> {
    observation(root, source_digest(root, |_, _, _| {})?)
}

fn observation(root: &Path, digest: String) -> Result<Value> {
    Ok(json!({
        "commit": git(root, &["rev-parse", "HEAD"])?.trim(),
        "branch": git(root, &["rev-parse", "--abbrev-ref", "HEAD"])?.trim(),
        "dirty": !git(root, &["status", "--porcelain"])?.trim().is_empty(),
        "digest": digest,
    }))
}

pub fn source(root: &Path) -> Result<Value> {
    let commit = git(root, &["rev-parse", "HEAD"])?;
    let diff = git(root, &["diff", "HEAD", "--", "."])?;
    let status = git(
        root,
        &[
            "status",
            "--porcelain",
            "--untracked-files=normal",
            "--",
            ".",
            ":(exclude)node_modules",
            ":(exclude)eval/node_modules",
        ],
    )?;
    Ok(json!({
        "commit": commit.trim(),
        "diff": sha256(diff.as_bytes()),
        "dirty": !status.is_empty(),
        "generatedDependencyPathsExcluded": ["node_modules", "eval/node_modules"],
        "digest": source_digest(root, |_, _, _| {})?,
    }))
}
