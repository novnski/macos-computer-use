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
const NATIVE_FILES: &[(&str, &str, u32)] = &[
    (
        "Contents/MacOS/macos-computer-use-worker",
        "main-executable",
        0o755,
    ),
    ("Contents/MacOS/mcu", "cli", 0o755),
    ("Contents/MacOS/mcu-server", "server", 0o755),
    ("Contents/MacOS/mcu-gateway", "gateway", 0o755),
    (
        "Contents/MacOS/mcu-substitution-guard",
        "substitution-guard",
        0o755,
    ),
    (
        "Contents/Helpers/macOS Computer Use Scripts.app/Contents/MacOS/macos-computer-use-scripts",
        "scripts-helper",
        0o755,
    ),
    ("Contents/Info.plist", "bundle-metadata", 0o644),
    (
        "Contents/Helpers/macOS Computer Use Scripts.app/Contents/Info.plist",
        "bundle-metadata",
        0o644,
    ),
    (
        "Contents/_CodeSignature/CodeResources",
        "bundle-seal",
        0o644,
    ),
    (
        "Contents/Helpers/macOS Computer Use Scripts.app/Contents/_CodeSignature/CodeResources",
        "bundle-seal",
        0o644,
    ),
    ("Contents/Resources/AppIcon.icns", "app-icon", 0o644),
    ("Contents/Resources/Assets.car", "app-icon", 0o644),
    (
        "Contents/Resources/mcp/skills/macos-computer-use/SKILL.md",
        "skill",
        0o644,
    ),
    (
        "Contents/Resources/rust-build-manifest.json",
        "build-manifest",
        0o644,
    ),
];

const LEGACY_HOST: &str = "Contents/MacOS/mcu-browser-host";
const LEGACY_BROWSER_FILES: &[&str] = &[
    LEGACY_HOST,
    "Contents/Resources/mcp/extension/background.js",
    "Contents/Resources/mcp/extension/setup.js",
    "Contents/Resources/mcp/extension/setup.html",
    "Contents/Resources/mcp/extension/manifest.json",
];

fn native_resource(relative: &str) -> Option<(&'static str, u32)> {
    if let Some(&(_, role, mode)) = NATIVE_FILES.iter().find(|(path, _, _)| *path == relative) {
        return Some((role, mode));
    }
    if !relative.starts_with("Contents/Resources/mcp/skills/") {
        return None;
    }
    let lower = relative.to_ascii_lowercase();
    let source = lower.strip_suffix(".map").unwrap_or(&lower);
    if source.rsplit_once('.').is_some_and(|(_, suffix)| {
        matches!(
            suffix,
            "js" | "cjs" | "mjs" | "jsx" | "ts" | "cts" | "mts" | "tsx"
        )
    }) {
        return None;
    }
    Some(("skill", 0o644))
}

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
/// reports its own code. Only rollback or repair in place may use an older signed layout.
pub(crate) fn check(app: &Path, installed_predecessor: bool) -> Result<()> {
    let bytes = fs::read(app.join("Contents/Resources/rust-build-manifest.json"))
        .map_err(|_| incomplete("Build manifest is missing"))?;
    let manifest: Value =
        serde_json::from_slice(&bytes).map_err(|_| incomplete("Build manifest is malformed"))?;
    let Some(resources) = manifest["resources"].as_array() else {
        if installed_predecessor {
            return Ok(());
        }
        return Err(incomplete("Build manifest has no resources inventory"));
    };
    let legacy =
        installed_predecessor && resources.iter().any(|entry| entry["path"] == LEGACY_HOST);
    let mut found = Vec::new();
    bundle_files(app, &mut found)?;
    let mut declared = std::collections::HashSet::new();
    for entry in resources {
        let relative = entry["path"].as_str().unwrap_or_default();
        let safe = relative.starts_with("Contents/")
            && !relative.contains('\\')
            && relative
                .split('/')
                .all(|part| !matches!(part, "" | "." | ".."));
        if !safe || !declared.insert(relative.to_owned()) {
            return Err(incomplete(format!(
                "Unsafe or duplicate package path: {relative:?}"
            )));
        }
        if !legacy {
            let (role, mode) = native_resource(relative)
                .ok_or_else(|| incomplete(format!("Unexpected native package file: {relative}")))?;
            if (entry["sealedByBundle"] == true) != SEALED.contains(&relative)
                || entry["kind"] != "file"
                || entry["role"] != role
                || entry["mode"].as_u64() != Some(u64::from(mode))
            {
                return Err(incomplete(format!(
                    "Incorrect package role, kind, or mode: {relative}"
                )));
            }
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
    for &(required, role, _) in NATIVE_FILES {
        // The predecessor's installer did not require generated asset catalogs or
        // the helper/outer bundle metadata and seals in its manifest.
        if legacy
            && (role == "bundle-seal"
                || (role == "bundle-metadata" && required != "Contents/Info.plist")
                || required == "Contents/Resources/Assets.car")
        {
            continue;
        }
        if !declared.contains(required) {
            return Err(incomplete(format!("Required file undeclared: {required}")));
        }
    }
    if legacy {
        for &required in LEGACY_BROWSER_FILES {
            if !declared.contains(required) {
                return Err(incomplete(format!("Required file undeclared: {required}")));
            }
        }
    }
    Ok(())
}
