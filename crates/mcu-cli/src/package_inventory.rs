//! Checks an app against its embedded build manifest before it can be installed.
use crate::{Failure, Result};
use serde_json::Value;
use std::{
    fs,
    os::unix::fs::MetadataExt,
    path::{Path, PathBuf},
};

/// Files whose final bytes only exist after the outer signature, so the manifest cannot hash them.
const SEALED: [&str; 3] = [
    "Contents/MacOS/macos-computer-use-worker",
    "Contents/_CodeSignature/CodeResources",
    "Contents/Resources/rust-build-manifest.json",
];
/// Required whatever a manifest says: a build that lost a file would still agree with itself.
const REQUIRED: [&str; 15] = [
    "Contents/MacOS/macos-computer-use-worker",
    "Contents/MacOS/mcu",
    "Contents/MacOS/mcu-server",
    "Contents/MacOS/mcu-gateway",
    "Contents/MacOS/mcu-browser-host",
    "Contents/MacOS/mcu-substitution-guard",
    "Contents/Helpers/macOS Computer Use Scripts.app/Contents/MacOS/macos-computer-use-scripts",
    "Contents/Info.plist",
    "Contents/Resources/AppIcon.icns",
    "Contents/Resources/mcp/extension/background.js",
    "Contents/Resources/mcp/extension/setup.js",
    "Contents/Resources/mcp/extension/setup.html",
    "Contents/Resources/mcp/extension/manifest.json",
    "Contents/Resources/mcp/skills/macos-computer-use/SKILL.md",
    "Contents/Resources/rust-build-manifest.json",
];
fn incomplete(message: impl Into<String>) -> Failure {
    Failure::new("package_incomplete", message.into(), 1)
}
fn bundle_files(directory: &Path, found: &mut Vec<PathBuf>) -> Result<()> {
    for entry in fs::read_dir(directory)? {
        let path = entry?.path();
        let kind = fs::symlink_metadata(&path)?.file_type();
        if kind.is_dir() {
            bundle_files(&path, found)?;
        } else if kind.is_file() {
            found.push(path);
        } else {
            return Err(incomplete(format!(
                "Package contains a non-regular file: {}",
                path.display()
            )));
        }
    }
    Ok(())
}
/// A valid signature can seal an incomplete build, so this runs before the signature checks and
/// reports its own code. `allow_unlisted` admits a predecessor built before the inventory existed.
pub(crate) fn check(app: &Path, allow_unlisted: bool) -> Result<()> {
    let bytes = fs::read(app.join("Contents/Resources/rust-build-manifest.json"))
        .map_err(|_| incomplete("Build manifest is missing"))?;
    let manifest: Value =
        serde_json::from_slice(&bytes).map_err(|_| incomplete("Build manifest is malformed"))?;
    let Some(resources) = manifest["resources"].as_array() else {
        if allow_unlisted {
            return Ok(());
        }
        return Err(incomplete("Build manifest has no resources inventory"));
    };
    let mut declared = std::collections::HashSet::new();
    for entry in resources {
        let relative = entry["path"].as_str().unwrap_or_default();
        let safe = relative.starts_with("Contents/")
            && Path::new(relative)
                .components()
                .all(|part| matches!(part, std::path::Component::Normal(_)));
        if !safe || !declared.insert(relative.to_owned()) {
            return Err(incomplete(format!(
                "Unsafe or duplicate package path: {relative:?}"
            )));
        }
        let path = app.join(relative);
        let metadata = fs::symlink_metadata(&path)
            .ok()
            .filter(fs::Metadata::is_file)
            .ok_or_else(|| incomplete(format!("Package file is missing: {relative}")))?;
        if u64::from(metadata.mode() & 0o777) != entry["mode"].as_u64().unwrap_or_default() {
            return Err(incomplete(format!("Package file mode differs: {relative}")));
        }
        if entry["sealedByBundle"].as_bool() == Some(true) && SEALED.contains(&relative) {
            continue;
        }
        let content = fs::read(&path)?;
        let digest = format!("{:x}", <sha2::Sha256 as sha2::Digest>::digest(&content));
        if entry["bytes"].as_u64() != Some(content.len() as u64)
            || entry["sha256"].as_str() != Some(digest.as_str())
        {
            return Err(incomplete(format!("Package file differs: {relative}")));
        }
    }
    let mut found = Vec::new();
    bundle_files(app, &mut found)?;
    for path in found {
        let relative = path
            .strip_prefix(app)
            .ok()
            .and_then(Path::to_str)
            .unwrap_or_default();
        // `stapler staple` adds this after every signature and hash already exist.
        if relative != "Contents/CodeResources" && !declared.contains(relative) {
            return Err(incomplete(format!("Undeclared package file: {relative}")));
        }
    }
    for required in REQUIRED {
        if !declared.contains(required) {
            return Err(incomplete(format!("Required file undeclared: {required}")));
        }
    }
    Ok(())
}
