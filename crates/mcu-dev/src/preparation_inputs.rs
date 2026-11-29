//! The version-2 receipt hashes JSON records in the frozen coordinator's field and UTF-16 order.
//! The version-3 receipt names its tools as typed data and involves no JavaScript runtime.
use anyhow::{Context, Result, bail, ensure};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    env, fs,
    io::{self, Read},
    os::unix::fs::{MetadataExt, OpenOptionsExt},
    path::{Component, Path, PathBuf},
    process::Command,
    time::Duration,
};

#[derive(Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(super) struct Inputs {
    pub dependencies_digest: String,
    pub tools_digest: String,
}
/// One native compiler as it resolves in the checkout: the file that runs and, when an installed
/// package ships it, that package. A replacement placed in `.bin` has no package.
#[derive(Serialize, Deserialize, PartialEq)]
pub(super) struct Compiler {
    name: String,
    path: PathBuf,
    sha256: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    package: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    version: Option<String>,
}
/// What a version-3 receipt binds in place of the version-2 tools digest. No field names Bun or
/// Node: neither takes part in a native preparation.
#[derive(Serialize, Deserialize, PartialEq)]
pub(super) struct NativeTools {
    toolchain: String,
    platform: String,
    architecture: String,
    rust: String,
    cargo: String,
    compilers: Vec<Compiler>,
    /// Each build variable with the sha256 of its value, so no value is written out.
    environment: Vec<(String, Option<String>)>,
}
#[derive(Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(super) struct NativeInputs {
    pub dependencies_digest: String,
    pub tools: NativeTools,
}

/// The package entries of a standard checkout, by the check each one serves.
const STANDARD: [(&str, &str); 5] = [
    ("check:source", "./scripts/mcu-dev check-source"),
    (
        "check:rust",
        "./scripts/mcu-cargo fmt --all -- --check && ./scripts/mcu-cargo clippy --workspace --all-targets --locked -- -D warnings",
    ),
    // The evaluation check has no package entry: the driver runs it.
    ("", "mcu-dev check-eval"),
    ("build", "./scripts/mcu-dev build"),
    ("check:catalog", "./scripts/mcu-dev check-catalog"),
];
/// The commands behind the five checks, in receipt order, each as argument lists that run one
/// after another. `None` unless every package entry is exactly the standard one and none has a
/// `pre` or `post` lifecycle entry (even an empty one): only then is starting these commands
/// directly the same as running the package entry.
pub(super) fn standard_commands(root: &Path) -> Result<Option<Vec<Vec<Vec<String>>>>> {
    let package = match fs::read(root.join("package.json")) {
        Ok(bytes) => serde_json::from_slice::<serde_json::Value>(&bytes).unwrap_or_default(),
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e.into()),
    };
    let scripts = &package["scripts"];
    let standard = STANDARD.iter().all(|(entry, line)| {
        entry.is_empty()
            || (scripts[entry] == *line
                && ["pre", "post"]
                    .iter()
                    .all(|hook| scripts.get(format!("{hook}{entry}")).is_none()))
    });
    Ok(standard.then(|| {
        let words = |command: &str| command.split(' ').map(str::to_owned).collect();
        STANDARD
            .iter()
            .map(|(_, line)| line.split(" && ").map(words).collect())
            .collect()
    }))
}

pub(super) fn digest(value: &impl Serialize) -> Result<String> {
    Ok(crate::provenance::sha256(&serde_json::to_vec(value)?))
}
pub(super) fn entries(dir: &Path) -> Result<Vec<PathBuf>> {
    let mut names = fs::read_dir(dir)?
        .map(|e| -> Result<_> {
            let e = e?;
            let name = e
                .file_name()
                .into_string()
                .map_err(|_| anyhow::anyhow!("non-UTF-8 receipt path"))?;
            Ok((name.encode_utf16().collect::<Vec<_>>(), e.path()))
        })
        .collect::<Result<Vec<_>>>()?;
    names.sort_unstable_by(|a, b| a.0.cmp(&b.0));
    Ok(names.into_iter().map(|(_, p)| p).collect())
}

pub(super) fn file_hash(path: &Path, follow: bool) -> Result<(String, u32)> {
    let mut opts = fs::OpenOptions::new();
    opts.read(true)
        .custom_flags(libc::O_NONBLOCK | if follow { 0 } else { libc::O_NOFOLLOW });
    let mut f = opts
        .open(path)
        .with_context(|| format!("read {}", path.display()))?;
    let m = f.metadata()?;
    ensure!(m.is_file(), "Not a regular file: {}", path.display());
    let mut hash = Sha256::new();
    let mut buf = [0; 64 * 1024];
    loop {
        let n = f.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hash.update(&buf[..n]);
    }
    let end = f.metadata()?;
    let identity = |s: &fs::Metadata| {
        (
            s.dev(),
            s.ino(),
            s.mode(),
            s.len(),
            s.mtime(),
            s.mtime_nsec(),
            s.ctime(),
            s.ctime_nsec(),
        )
    };
    let current = if follow {
        fs::metadata(path)?
    } else {
        fs::symlink_metadata(path)?
    };
    ensure!(
        identity(&m) == identity(&end) && identity(&m) == identity(&current),
        "File changed while hashing: {}",
        path.display()
    );
    Ok((hex::encode(hash.finalize()), m.mode()))
}

// The inputs to VM preparation still include legacy compilers. Match the versions that actually
// participated until the remaining source and evaluation checks are native.
pub(super) fn version(root: &Path, command: &str, args: &[&str]) -> Result<String> {
    let out = crate::build_process::capture(
        Command::new(command).current_dir(root).args(args),
        Some(Duration::from_secs(30)),
    )?;
    ensure!(!out.exceeded, "oversized version result");
    ensure!(
        out.code == 0,
        "{command} {args:?} failed ({}): {}",
        out.code,
        String::from_utf8_lossy(&out.stderr).trim()
    );
    Ok(String::from_utf8(out.stdout)?.trim().to_owned())
}

// Follow existing symlink ancestors before interpreting "..", even if the
// final component is absent. Preserve the separately hashed original link text.
fn missing_target(path: &Path, depth: usize) -> Result<PathBuf> {
    ensure!(depth < 64, "dependency link chain is too deep");
    let mut physical = PathBuf::new();
    for part in path.components() {
        match part {
            Component::CurDir => {}
            Component::ParentDir => {
                physical.pop();
            }
            Component::Normal(name) => {
                physical.push(name);
                match fs::symlink_metadata(&physical) {
                    Ok(meta) if meta.is_symlink() => {
                        let target = fs::read_link(&physical)?;
                        physical.pop();
                        physical = missing_target(&physical.join(target), depth + 1)?;
                    }
                    Ok(_) => {}
                    Err(e) if e.kind() == io::ErrorKind::NotFound => {}
                    Err(e) => return Err(e.into()),
                }
            }
            other => physical.push(other.as_os_str()),
        }
    }
    Ok(physical)
}

fn walk_dependencies(base: &Path, path: &Path, hash: &mut Sha256) -> Result<()> {
    let meta = fs::symlink_metadata(path)?;
    hash.update(serde_json::to_vec(&(
        path.strip_prefix(base)?,
        meta.mode(),
    ))?);
    if meta.is_dir() {
        for p in entries(path)? {
            walk_dependencies(base, &p, hash)?;
        }
    } else if meta.is_symlink() {
        let link = fs::read_link(path)?;
        let (target, missing) = match path.canonicalize() {
            Ok(p) => (p, false),
            Err(e) if e.kind() == io::ErrorKind::NotFound => (
                missing_target(&path.parent().unwrap().join(&link), 0)?,
                true,
            ),
            Err(e) => return Err(e.into()),
        };
        ensure!(
            target.starts_with(base),
            "Prepared reuse requires dependency links inside their tree: {}",
            path.display()
        );
        hash.update(serde_json::to_vec(&("link", link, missing))?);
    } else if meta.is_file() {
        let (sum, mode) = file_hash(path, false)?;
        ensure!(mode == meta.mode(), "dependency mode changed");
        hash.update(sum);
    } else {
        bail!("Unsupported dependency file type: {}", path.display());
    }
    Ok(())
}
pub(super) fn dependencies(root: &Path) -> Result<String> {
    let mut hash = Sha256::new();
    for rel in ["node_modules", "eval/node_modules"] {
        let path = root.join(rel);
        if rel == "eval/node_modules"
            && matches!(fs::symlink_metadata(&path),Err(e) if e.kind()==io::ErrorKind::NotFound)
        {
            hash.update("no-eval-node-modules");
            break;
        }
        let base = path.canonicalize()?;
        hash.update(serde_json::to_vec(&(rel, &base))?);
        walk_dependencies(&base, &base, &mut hash)?;
    }
    Ok(hex::encode(hash.finalize()))
}
fn environment() -> Vec<(&'static str, Option<String>)> {
    [
        "MACOS_COMPUTER_USE_UNIVERSAL",
        "MACOS_COMPUTER_USE_SIGNING_IDENTITY",
        "MACOS_COMPUTER_USE_NODE_PATH",
        "SDKROOT",
        "MACOSX_DEPLOYMENT_TARGET",
        "RUSTFLAGS",
        "CARGO_ENCODED_RUSTFLAGS",
        "CARGO_BUILD_TARGET",
        "RUSTC_WRAPPER",
        "RUSTC_WORKSPACE_WRAPPER",
    ]
    .into_iter()
    .map(|name| (name, env::var(name).ok()))
    .collect()
}
pub(super) fn tools(root: &Path, bun: &str, architecture: &str) -> Result<String> {
    #[derive(Serialize)]
    struct Toolchain<'a> {
        bun: &'a str,
        platform: &'static str,
        architecture: &'a str,
        node: String,
        rust: String,
        cargo: String,
        environment: Vec<(&'static str, Option<String>)>,
    }
    ensure!(
        matches!(architecture, "arm64" | "x64"),
        "invalid coordinator architecture"
    );
    digest(&Toolchain {
        bun,
        platform: "darwin",
        architecture,
        node: version(root, "node", &["--version"])?,
        rust: version(root, "rustc", &["--version", "--verbose"])?,
        cargo: version(root, "cargo", &["--version"])?,
        environment: environment(),
    })
}
/// The installed package that ships `binary`, read from the nearest manifest inside its package.
fn shipped_by(binary: &Path) -> Option<(String, String)> {
    for directory in binary.ancestors().skip(1) {
        if directory
            .file_name()
            .is_some_and(|name| name == "node_modules" || name == ".bin")
        {
            return None;
        }
        if let Ok(bytes) = fs::read(directory.join("package.json")) {
            let manifest: serde_json::Value = serde_json::from_slice(&bytes).ok()?;
            let text = |key: &str| manifest[key].as_str().map(str::to_owned);
            return text("name").zip(text("version"));
        }
    }
    None
}
/// The tools of a native preparation, each identified by what actually runs.
pub(super) fn native_tools(root: &Path, architecture: &str) -> Result<NativeTools> {
    use crate::host_tools::Tool;
    ensure!(
        matches!(architecture, "arm64" | "x64"),
        "invalid coordinator architecture"
    );
    let compiler = |name: &str, tool: Tool| -> Result<Compiler> {
        let path = tool.binary(root)?;
        let (package, version) = shipped_by(&path).unzip();
        Ok(Compiler {
            name: name.to_owned(),
            sha256: file_hash(&path, true)?.0,
            path,
            package,
            version,
        })
    };
    Ok(NativeTools {
        toolchain: "native".to_owned(),
        platform: "darwin".to_owned(),
        architecture: architecture.to_owned(),
        rust: version(root, "rustc", &["--version", "--verbose"])?,
        cargo: version(root, "cargo", &["--version"])?,
        compilers: vec![
            compiler("typescript", Tool::Typescript)?,
            compiler("biome", Tool::Biome)?,
        ],
        environment: environment()
            .into_iter()
            .map(|(name, value)| {
                let hashed = value.map(|text| crate::provenance::sha256(text.as_bytes()));
                (name.to_owned(), hashed)
            })
            .collect(),
    })
}
pub(super) fn native(root: &Path, architecture: &str) -> Result<NativeInputs> {
    Ok(NativeInputs {
        dependencies_digest: dependencies(root)?,
        tools: native_tools(root, architecture)?,
    })
}
pub(super) fn collect(root: &Path, bun: &str, architecture: &str) -> Result<Inputs> {
    Ok(Inputs {
        dependencies_digest: dependencies(root)?,
        tools_digest: tools(root, bun, architecture)?,
    })
}
