//! The version-2 receipt hashes JSON records in the frozen coordinator's field and UTF-16 order.
use anyhow::{Context, Result, bail, ensure};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    env, fs,
    io::{self, Read},
    os::unix::fs::{MetadataExt, OpenOptionsExt},
    path::{Component, Path, PathBuf},
    process::{Command, Stdio},
    time::Duration,
};

#[derive(Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(super) struct Inputs {
    pub dependencies_digest: String,
    pub tools_digest: String,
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
    let stdout = tempfile::tempfile()?;
    let stderr = tempfile::tempfile()?;
    let mut cmd = Command::new(command);
    cmd.current_dir(root)
        .args(args)
        .stdin(Stdio::null())
        .stdout(stdout.try_clone()?)
        .stderr(stderr.try_clone()?);
    // Bound writes between polls as well as after exit, including the unused stream.
    use std::os::unix::process::CommandExt;
    unsafe {
        cmd.pre_exec(|| {
            let mut limit = libc::rlimit {
                rlim_cur: 0,
                rlim_max: 0,
            };
            if libc::getrlimit(libc::RLIMIT_FSIZE, &mut limit) != 0 {
                return Err(io::Error::last_os_error());
            }
            limit.rlim_cur = limit.rlim_cur.min(1024 * 1024 + 1);
            limit.rlim_max = limit.rlim_cur;
            if libc::setrlimit(libc::RLIMIT_FSIZE, &limit) != 0 {
                return Err(io::Error::last_os_error());
            }
            Ok(())
        });
    }
    let status = crate::build_process::run_bounded(
        &mut cmd,
        Some((Duration::from_secs(30), [&stdout, &stderr])),
    )?;
    ensure!(
        stdout.metadata()?.len() <= 1024 * 1024 && stderr.metadata()?.len() <= 1024 * 1024,
        "oversized version result"
    );
    use std::io::Seek;
    let read = |mut f: fs::File| -> Result<String> {
        f.rewind()?;
        ensure!(
            f.metadata()?.len() <= 1024 * 1024,
            "oversized version result"
        );
        let mut s = String::new();
        f.read_to_string(&mut s)?;
        Ok(s.trim().to_owned())
    };
    ensure!(
        status == 0,
        "{command} {args:?} failed ({status}): {}",
        read(stderr)?
    );
    read(stdout)
}

fn lexical(path: &Path) -> PathBuf {
    let mut result = PathBuf::new();
    for part in path.components() {
        match part {
            Component::CurDir => {}
            Component::ParentDir => {
                result.pop();
            }
            other => result.push(other.as_os_str()),
        }
    }
    result
}

// Resolve an absent leaf relative to the physical containing directory. A dangling link through
// an already-redirected ancestor must not make an external tree look local.
fn missing_target(p: &Path, depth: usize) -> Result<PathBuf> {
    ensure!(depth < 64, "dependency link chain is too deep");
    match p.canonicalize() {
        Ok(path) => Ok(path),
        Err(e) if e.kind() == io::ErrorKind::NotFound => {
            let parent = p.parent().context("missing dependency parent")?;
            if fs::symlink_metadata(p).is_ok_and(|m| m.is_symlink()) {
                return missing_target(&lexical(&parent.join(fs::read_link(p)?)), depth + 1);
            }
            Ok(missing_target(parent, depth + 1)?
                .join(p.file_name().context("missing dependency leaf")?))
        }
        Err(e) => Err(e.into()),
    }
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
                missing_target(&lexical(&path.parent().unwrap().join(&link)), 0)?,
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
    let environment = [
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
    .collect();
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
        environment,
    })
}
pub(super) fn collect(root: &Path, bun: &str, architecture: &str) -> Result<Inputs> {
    Ok(Inputs {
        dependencies_digest: dependencies(root)?,
        tools_digest: tools(root, bun, architecture)?,
    })
}
