//! The identity of a packaged worker app: what it ships, with which modes, and whether its own
//! build manifest accounts for every byte. These are the opening checks of the
//! rust-distribution-package suite, in its order and with its wording. The literal lists are the
//! oracle and are deliberately not taken from the production inventory, so a shared omission
//! cannot pass both. Read-only: nothing is launched, installed, packaged or signed.
//!
//!   mcu-dev package-identity APP [--dmg-payload APP] [--npm-payload APP]
use crate::guest;
use anyhow::{Context, Result, anyhow, bail, ensure};
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet},
    ffi::{c_int, c_void},
    fs,
    io::Read,
    os::unix::fs::PermissionsExt,
    path::Path,
    process::{Command, Stdio},
};

const USAGE: &str = "usage: mcu-dev package-identity APP [--dmg-payload APP] [--npm-payload APP]";
const MANIFEST: &str = "Contents/Resources/rust-build-manifest.json";
const REQUIRED: [&str; 14] = [
    "Contents/Info.plist",
    "Contents/MacOS/macos-computer-use-worker",
    "Contents/MacOS/mcu",
    "Contents/MacOS/mcu-gateway",
    "Contents/MacOS/mcu-server",
    "Contents/MacOS/mcu-substitution-guard",
    "Contents/Helpers/macOS Computer Use Scripts.app/Contents/Info.plist",
    "Contents/Helpers/macOS Computer Use Scripts.app/Contents/MacOS/macos-computer-use-scripts",
    "Contents/Helpers/macOS Computer Use Scripts.app/Contents/_CodeSignature/CodeResources",
    "Contents/Resources/AppIcon.icns",
    "Contents/Resources/Assets.car",
    "Contents/Resources/mcp/skills/macos-computer-use/SKILL.md",
    "Contents/Resources/rust-build-manifest.json",
    "Contents/_CodeSignature/CodeResources",
];
/// Written by the outer signature, so the build manifest cannot hold their hashes.
const UNHASHED: [&str; 3] = [
    "Contents/MacOS/macos-computer-use-worker",
    "Contents/_CodeSignature/CodeResources",
    "Contents/Resources/rust-build-manifest.json",
];
const EXTENSION: &str = "Contents/Resources/mcp/extension/";

#[repr(C)]
struct Sha256State {
    count: [u32; 2],
    hash: [u32; 8],
    wbuf: [u32; 16],
}
// CommonCrypto ships in libSystem. It is independent of the digest code inside the product.
unsafe extern "C" {
    fn CC_SHA256_Init(state: *mut Sha256State) -> c_int;
    fn CC_SHA256_Update(state: *mut Sha256State, data: *const c_void, len: u32) -> c_int;
    fn CC_SHA256_Final(digest: *mut u8, state: *mut Sha256State) -> c_int;
}

fn sha256(path: &Path) -> Result<String> {
    let mut file = fs::File::open(path).with_context(|| format!("open {}", path.display()))?;
    let mut state = Sha256State {
        count: [0; 2],
        hash: [0; 8],
        wbuf: [0; 16],
    };
    // SAFETY: `state` is the layout CommonCrypto declares and lives for all three calls.
    ensure!(
        unsafe { CC_SHA256_Init(&mut state) } == 1,
        "SHA-256 unavailable"
    );
    let mut chunk = vec![0u8; 65_536];
    loop {
        let read = file
            .read(&mut chunk)
            .with_context(|| format!("read {}", path.display()))?;
        if read == 0 {
            break;
        }
        // SAFETY: `chunk` holds `read` initialized bytes, and `read` fits in 32 bits.
        ensure!(
            unsafe { CC_SHA256_Update(&mut state, chunk.as_ptr().cast(), read as u32) } == 1,
            "SHA-256 update failed"
        );
    }
    let mut digest = [0u8; 32];
    // SAFETY: `digest` has room for the 32 bytes CommonCrypto writes.
    ensure!(
        unsafe { CC_SHA256_Final(digest.as_mut_ptr(), &mut state) } == 1,
        "SHA-256 finalization failed"
    );
    Ok(digest.iter().map(|byte| format!("{byte:02x}")).collect())
}

/// One shipped file: the digest of its bytes and its permission bits.
#[derive(Debug, PartialEq, Eq)]
pub struct Shipped {
    pub sha256: String,
    pub mode: u32,
}

/// The regular files of an app by path relative to it, in the order the walk meets them: each
/// directory's names in UTF-16 order, a directory's contents in its place.
#[derive(Debug, Default)]
pub struct Files {
    rows: Vec<(String, Shipped)>,
    index: HashMap<String, usize>,
}

impl Files {
    /// Anything that is neither a directory nor a regular file ends the walk.
    pub fn read(app: &Path) -> Result<Self> {
        let mut files = Self::default();
        files.walk(&std::path::absolute(app)?, "")?;
        Ok(files)
    }

    pub fn get(&self, path: &str) -> Option<&Shipped> {
        self.index.get(path).map(|&row| &self.rows[row].1)
    }

    pub fn count(&self) -> usize {
        self.rows.len()
    }

    pub fn iter(&self) -> impl Iterator<Item = (&str, &Shipped)> {
        self.rows.iter().map(|(path, file)| (path.as_str(), file))
    }

    fn walk(&mut self, directory: &Path, prefix: &str) -> Result<()> {
        let mut names = Vec::new();
        let entries =
            fs::read_dir(directory).with_context(|| format!("read {}", directory.display()))?;
        for entry in entries {
            names.push(entry?.file_name().into_string().map_err(|name| {
                anyhow!(
                    "Shipped name is not UTF-8: {}",
                    directory.join(name).display()
                )
            })?);
        }
        names.sort_by_cached_key(|name| utf16(name));
        for name in names {
            let path = directory.join(&name);
            let relative = if prefix.is_empty() {
                name
            } else {
                format!("{prefix}/{name}")
            };
            // Never followed: a link to a directory is a non-regular shipped file.
            let metadata =
                fs::symlink_metadata(&path).with_context(|| format!("stat {}", path.display()))?;
            if metadata.is_dir() {
                self.walk(&path, &relative)?;
                continue;
            }
            ensure!(
                metadata.is_file(),
                "Non-regular shipped file {}",
                path.display()
            );
            let file = Shipped {
                sha256: sha256(&path)?,
                mode: metadata.permissions().mode() & 0o777,
            };
            self.index.insert(relative.clone(), self.rows.len());
            self.rows.push((relative, file));
        }
        Ok(())
    }
}

fn utf16(text: &str) -> Vec<u16> {
    text.encode_utf16().collect()
}

/// A file directly inside a directory named `MacOS` that is not at the top of the app.
fn in_macos(path: &str) -> bool {
    path.rsplit_once('/')
        .is_some_and(|(directory, name)| !name.is_empty() && directory.ends_with("/MacOS"))
}

/// JavaScript or TypeScript by name, with or without `.map`. ASCII case only, as the suite's
/// pattern has no Unicode flag.
fn script_like(path: &str) -> bool {
    let lower = path.to_ascii_lowercase();
    let name = lower.strip_suffix(".map").unwrap_or(&lower);
    [".js", ".ts", ".cjs", ".mjs", ".cts", ".mts", ".jsx", ".tsx"]
        .iter()
        .any(|extension| name.ends_with(extension))
}

/// A resource's `path` as the suite's `Map` keys it: equal primitives are one key, and an object
/// or array is a key of its own.
#[derive(PartialEq, Eq, Hash)]
enum Key<'a> {
    Absent,
    Null,
    Bool(bool),
    Number(u64),
    Text(&'a str),
    Own(usize),
}

/// A resource's `path`. Only an object can have one.
fn declared_path(entry: &Value) -> Option<&Value> {
    entry.as_object().and_then(|entry| entry.get("path"))
}

/// JavaScript truthiness of a parsed JSON member.
fn truthy(value: Option<&Value>) -> bool {
    match value {
        None | Some(Value::Null) => false,
        Some(Value::Bool(value)) => *value,
        Some(Value::Number(number)) => number.as_f64().is_some_and(|number| number != 0.0),
        Some(Value::String(text)) => !text.is_empty(),
        Some(_) => true,
    }
}

/// A value as a JavaScript template spells it. Numbers outside the plain decimal range differ.
fn spelled(value: Option<&Value>) -> String {
    match value {
        None => "undefined".into(),
        Some(Value::String(text)) => text.clone(),
        Some(Value::Object(_)) => "[object Object]".into(),
        Some(Value::Array(items)) => items
            .iter()
            .map(|item| match item {
                Value::Null => String::new(),
                item => spelled(Some(item)),
            })
            .collect::<Vec<_>>()
            .join(","),
        Some(other) => other.to_string(),
    }
}

/// What the opening checks establish about a candidate.
pub struct Identity {
    pub files: Files,
    /// `buildId` as the candidate's build manifest states it.
    pub build_id: Value,
}

/// Every shipped file is expected, has its declared mode and hash, and is under a valid seal.
pub fn identity(candidate: &Path) -> Result<Identity> {
    let files = Files::read(candidate)?;
    for path in REQUIRED {
        ensure!(files.get(path).is_some(), "Candidate lacks {path}");
    }
    let executables = || REQUIRED.into_iter().filter(|path| in_macos(path));
    for path in executables() {
        ensure!(
            files.get(path).is_some_and(|file| file.mode == 0o755),
            "Mode of {path}"
        );
    }
    let manifest_path = candidate.join(MANIFEST);
    let manifest =
        fs::read(&manifest_path).with_context(|| format!("read {}", manifest_path.display()))?;
    let manifest: Value = serde_json::from_slice(&manifest)
        .with_context(|| format!("{} is not JSON", manifest_path.display()))?;
    let resources = manifest
        .get("resources")
        .and_then(Value::as_array)
        .context("The build manifest has no resources list")?;
    let mut keys = HashSet::new();
    let mut declared = HashMap::new();
    for (row, entry) in resources.iter().enumerate() {
        ensure!(!entry.is_null(), "Build manifest resource {row} is null");
        keys.insert(match declared_path(entry) {
            None => Key::Absent,
            Some(Value::Null) => Key::Null,
            Some(Value::Bool(value)) => Key::Bool(*value),
            // Zero has one key whatever its sign.
            Some(Value::Number(number)) => {
                Key::Number((number.as_f64().unwrap_or(f64::NAN) + 0.0).to_bits())
            }
            Some(Value::String(path)) => {
                declared.insert(path.as_str(), entry);
                Key::Text(path)
            }
            Some(_) => Key::Own(row),
        });
    }
    ensure!(keys.len() == resources.len(), "Duplicate manifest path");
    for (path, file) in files.iter() {
        let entry = declared
            .get(path)
            .with_context(|| format!("Shipped file has no identity: {path}"))?;
        // Strict, as the suite compares: a number equal to the mode, a string equal to the hash.
        ensure!(
            entry.get("mode").and_then(Value::as_f64) == Some(f64::from(file.mode)),
            "Declared mode of {path}"
        );
        if truthy(entry.get("sealedByBundle")) {
            ensure!(
                UNHASHED.contains(&path),
                "Only outer-signing outputs may go unhashed: {path}"
            );
        } else {
            ensure!(
                entry.get("sha256").and_then(Value::as_str) == Some(file.sha256.as_str()),
                "Declared hash of {path}"
            );
        }
    }
    for entry in resources {
        let path = declared_path(entry);
        ensure!(
            matches!(path, Some(Value::String(path)) if files.get(path).is_some()),
            "Declared file not shipped: {}",
            spelled(path)
        );
    }
    let mut shipped: Vec<&str> = files
        .iter()
        .map(|(path, _)| path)
        .filter(|path| in_macos(path))
        .collect();
    shipped.sort_by_cached_key(|path| utf16(path));
    let mut expected: Vec<&str> = executables().collect();
    expected.sort_by_cached_key(|path| utf16(path));
    ensure!(
        shipped == expected,
        "Shipped executables are {shipped:?}, not {expected:?}"
    );
    for (path, _) in files.iter() {
        ensure!(!script_like(path), "Script shipped: {path}");
        ensure!(
            !path.starts_with(EXTENSION),
            "Retired browser extension: {path}"
        );
    }
    let verify = Command::new("codesign")
        .args(["--verify", "--deep", "--strict"])
        .arg(candidate)
        .stdin(Stdio::null())
        .output()
        .context("start codesign")?;
    ensure!(
        verify.status.success(),
        "codesign --verify --deep --strict {} ({}): {}",
        candidate.display(),
        verify.status,
        String::from_utf8_lossy(&verify.stderr).trim_end()
    );
    Ok(Identity {
        build_id: manifest.get("buildId").cloned().unwrap_or(Value::Null),
        files,
    })
}

/// A channel's copy ships exactly the candidate's files, byte for byte and mode for mode.
pub fn same_payload(candidate: &Files, copy: &Path, label: &str) -> Result<()> {
    let copy = Files::read(copy)?;
    ensure!(
        copy.count() == candidate.count()
            && copy
                .iter()
                .all(|(path, file)| candidate.get(path) == Some(file)),
        "{label}"
    );
    Ok(())
}

/// Command-line entry. VM only, like the suite these checks come from.
pub fn command(args: &[String]) -> Result<()> {
    guest::require_vm("package identity")?;
    let [candidate, rest @ ..] = args else {
        bail!(USAGE)
    };
    ensure!(
        !candidate.starts_with("--") && rest.len().is_multiple_of(2),
        USAGE
    );
    let mut copies = Vec::new();
    for pair in rest.chunks(2) {
        let label = match pair[0].as_str() {
            "--dmg-payload" => "DMG payload equals the candidate",
            "--npm-payload" => "npm payload equals the candidate",
            _ => bail!(USAGE),
        };
        copies.push((label, Path::new(&pair[1])));
    }
    let identity = identity(Path::new(candidate))?;
    let count = identity.files.count();
    let mut checks = vec![format!(
        "every one of {count} shipped files has an identity"
    )];
    for (label, copy) in copies {
        same_payload(&identity.files, copy, label)?;
        checks.push(label.into());
    }
    // What was read, so that a caller can compare other copies later without reading it again.
    let shipped: serde_json::Map<String, Value> = identity
        .files
        .iter()
        .map(|(path, file)| {
            let row = json!({"sha256": file.sha256, "mode": file.mode});
            (path.to_string(), row)
        })
        .collect();
    let report = json!({
        "buildId": identity.build_id, "files": count, "checks": checks, "shipped": shipped,
    });
    println!("{}", serde_json::to_string_pretty(&report)?);
    Ok(())
}
