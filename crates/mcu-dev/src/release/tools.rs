//! One bounded tool at a time, and the comparisons the channels share.
use std::{fs, os::unix::fs::symlink, path::Path, process::Command, time::Duration};

use anyhow::{Context, Result, bail, ensure};
use serde_json::Value;

use crate::{build_process, inventory};

/// A local tool that has not answered in ten minutes is stuck.
pub(super) const LOCAL: Option<Duration> = Some(Duration::from_secs(600));

/// The last `limit` bytes of what a tool said, on a character boundary.
pub(super) fn tail(said: &str, limit: usize) -> &str {
    let from = said.len().saturating_sub(limit);
    (from..=said.len())
        .find(|index| said.is_char_boundary(*index))
        .map_or("", |index| &said[index..])
}

/// One tool, in the checkout, with the caller's environment. A failure carries the tool's own
/// last words.
pub(super) fn tool(root: &Path, argv: &[&str], limit: Option<Duration>) -> Result<String> {
    let output = build_process::capture(
        Command::new(argv[0]).args(&argv[1..]).current_dir(root),
        limit,
    )?;
    ensure!(!output.exceeded, "{} produced too much output", argv[0]);
    let stdout = String::from_utf8_lossy(&output.stdout).into_owned();
    if output.code != 0 {
        let stderr = String::from_utf8_lossy(&output.stderr);
        let said = if stderr.is_empty() { &stdout } else { &*stderr };
        bail!("{} exited {}: {}", argv[0], output.code, tail(said, 1800));
    }
    Ok(stdout)
}

pub(super) fn text(path: &Path) -> Result<&str> {
    path.to_str()
        .with_context(|| format!("{} is not UTF-8", path.display()))
}

/// Files with their modes, directories and links as they are. The candidate is never changed.
pub(super) fn copy_tree(from: &Path, to: &Path) -> Result<()> {
    let kind = fs::symlink_metadata(from)
        .with_context(|| format!("reading {}", from.display()))?
        .file_type();
    if kind.is_symlink() {
        symlink(fs::read_link(from)?, to)?;
    } else if kind.is_dir() {
        fs::create_dir(to).with_context(|| format!("creating {}", to.display()))?;
        for entry in fs::read_dir(from)? {
            let entry = entry?;
            copy_tree(&entry.path(), &to.join(entry.file_name()))?;
        }
        fs::set_permissions(to, fs::metadata(from)?.permissions())?;
    } else {
        fs::copy(from, to).with_context(|| format!("copying {}", from.display()))?;
    }
    Ok(())
}

/// Every way `copy` differs from `candidate` in shipped paths, content or mode.
fn differences(candidate: &Path, copy: &Path) -> Result<Vec<String>> {
    let rows = |app: &Path| -> Result<Vec<Value>> {
        Ok(inventory::files(app)?
            .as_array()
            .cloned()
            .unwrap_or_default())
    };
    let (left, right) = (rows(candidate)?, rows(copy)?);
    let find =
        |rows: &'_ [Value], path: &Value| rows.iter().find(|row| &row["path"] == path).cloned();
    let mut found = Vec::new();
    for file in &left {
        match find(&right, &file["path"]) {
            None => found.push(format!("missing {}", file["path"].as_str().unwrap_or(""))),
            Some(other) if other["sha256"] != file["sha256"] => {
                found.push(format!("content {}", file["path"].as_str().unwrap_or("")))
            }
            Some(other) if other["mode"] != file["mode"] => {
                found.push(format!("mode {}", file["path"].as_str().unwrap_or("")))
            }
            Some(_) => {}
        }
    }
    for file in &right {
        if find(&left, &file["path"]).is_none() {
            found.push(format!("extra {}", file["path"].as_str().unwrap_or("")));
        }
    }
    Ok(found)
}

/// Inventory rows in the order the earlier packager wrote them: depth first, with each
/// directory's names sorted by UTF-16 code unit. `inventory::files` sorts whole paths, which
/// puts `skills.json` before `skills/guide.md`.
pub(super) fn packager_order(rows: Value) -> Value {
    let Value::Array(mut rows) = rows else {
        return rows;
    };
    rows.sort_by_cached_key(|row| -> Vec<Vec<u16>> {
        let path = row["path"].as_str().unwrap_or_default();
        path.split('/')
            .map(|name| name.encode_utf16().collect())
            .collect()
    });
    Value::Array(rows)
}

/// The report carries the frozen one-line reason; the paths that differ go to stderr.
pub(super) fn same_payload(candidate: &Path, copy: &Path, reason: &'static str) -> Result<()> {
    let changed = differences(candidate, copy)?;
    if !changed.is_empty() {
        eprintln!("{}", changed.join("\n"));
        bail!(reason);
    }
    Ok(())
}

pub(super) fn signature(root: &Path, app: &Path) -> Result<()> {
    tool(
        root,
        &["codesign", "--verify", "--deep", "--strict", text(app)?],
        LOCAL,
    )
    .map(drop)
}

pub(super) fn rust_runtime(root: &Path, app: &Path) -> Result<()> {
    let cli = app.join("Contents/MacOS/mcu");
    let reply: Value =
        serde_json::from_str(&tool(root, &[text(&cli)?, "version", "--json"], LOCAL)?)
            .context("mcu version printed no JSON")?;
    ensure!(
        reply["data"]["runtime"] == "rust",
        "Packaged CLI does not report the Rust runtime"
    );
    Ok(())
}
