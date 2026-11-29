//! Resolve the already-installed native tools in the selected checkout. No install or runtime shim.
use anyhow::{Context, Result, bail, ensure};
use indexmap::IndexMap;
use serde::Deserialize;
use serde_json::Value;
use std::{
    env, fs,
    io::Read,
    path::{Path, PathBuf},
};

pub(super) fn architecture() -> Result<&'static str> {
    let a = env::var("MCU_HOST_CHECK_ARCH").unwrap_or_else(|_| env::consts::ARCH.to_owned());
    match a.as_str() {
        "arm64" | "aarch64" => Ok("arm64"),
        "x64" | "x86_64" => Ok("x64"),
        _ => bail!("Unsupported compiler architecture {a}"),
    }
}
fn installed(from: &Path, name: &str) -> Result<PathBuf> {
    for dir in from.ancestors() {
        if dir.file_name().is_some_and(|n| n == "node_modules") {
            continue;
        }
        let p = dir.join("node_modules").join(name);
        if p.try_exists()? {
            return Ok(p.canonicalize()?);
        }
    }
    bail!("Missing installed native tool dependency {name}")
}
fn executable(path: &Path) -> Result<PathBuf> {
    let p = path
        .canonicalize()
        .with_context(|| format!("Missing native executable {}", path.display()))?;
    let mut magic = [0; 4];
    fs::File::open(&p)?.read_exact(&mut magic)?;
    ensure!(
        matches!(
            u32::from_be_bytes(magic),
            0xcffaedfe | 0xfeedfacf | 0xcafebabe | 0xbebafeca | 0xcafebabf | 0xbfbafeca
        ),
        "Expected a compiled Mach-O tool at {}; script overrides require a native replacement",
        p.display()
    );
    Ok(p)
}
#[derive(Deserialize)]
#[serde(untagged)]
enum Export {
    Path(String),
    Sequence(Vec<Export>),
    Map(IndexMap<String, Export>),
    Absent(()),
}
impl Export {
    fn target(&self) -> Option<&str> {
        match self {
            Self::Path(p) => Some(p),
            Self::Absent(()) => None,
            Self::Sequence(list) => list.iter().find_map(Self::target),
            Self::Map(map) => map
                .iter()
                .filter(|(k, _)| {
                    matches!(
                        k.as_str(),
                        "node-addons" | "node" | "require" | "module-sync" | "default"
                    )
                })
                .find_map(|(_, v)| v.target()),
        }
    }
    fn resolve(&self, key: &str) -> Option<String> {
        if let Self::Map(map) = self
            && map.keys().any(|k| k.starts_with('.'))
        {
            if let Some(v) = map.get(key) {
                return v.target().map(str::to_owned);
            }
            let (v, star) = map
                .iter()
                .filter_map(|(k, v)| {
                    let (left, right) = k.split_once('*')?;
                    let star = key.strip_prefix(left)?.strip_suffix(right)?;
                    Some(((left.len(), k.len()), (v, star)))
                })
                .max_by_key(|(size, _)| *size)?
                .1;
            return v.target().map(|s| s.replace('*', star));
        }
        (key == ".")
            .then(|| self.target())
            .flatten()
            .map(str::to_owned)
    }
}
#[derive(Deserialize, Default)]
struct Entry {
    main: Option<String>,
    exports: Option<Export>,
}
fn file_or_directory(path: &Path, depth: u8) -> Result<PathBuf> {
    ensure!(depth < 8, "cyclic tool package entry point");
    if path.is_file() {
        return executable(path);
    }
    for ext in [".js", ".json", ".node"] {
        let mut p = path.as_os_str().to_owned();
        p.push(ext);
        let p = PathBuf::from(p);
        if p.is_file() {
            return executable(&p);
        }
    }
    if path.is_dir() {
        let manifest = path.join("package.json");
        if manifest.is_file() {
            let entry: Entry = serde_json::from_slice(&fs::read(manifest)?)?;
            if let Some(main) = entry
                .main
                .filter(|s| !s.is_empty() && s != "." && s != "./")
                && let Ok(p) = file_or_directory(&path.join(main), depth + 1)
            {
                return Ok(p);
            }
        }
        return file_or_directory(&path.join("index"), depth + 1);
    }
    bail!("Missing BIOME_BINARY executable {}", path.display())
}
fn override_path(from: &Path, spec: &str) -> Result<PathBuf> {
    let path = Path::new(spec);
    if path.is_absolute()
        || spec == "."
        || spec == ".."
        || spec.starts_with("./")
        || spec.starts_with("../")
    {
        return file_or_directory(&from.join(path), 0);
    }
    let count = if spec.starts_with('@') { 2 } else { 1 };
    let name = spec.split('/').take(count).collect::<Vec<_>>().join("/");
    let package = installed(from, &name)?;
    let rest = spec.strip_prefix(&name).unwrap();
    let key = format!(".{rest}");
    let manifest = package.join("package.json");
    let entry: Entry = if manifest.is_file() {
        serde_json::from_slice(&fs::read(manifest)?)?
    } else {
        Entry::default()
    };
    if let Some(exports) = entry.exports {
        let target = exports
            .resolve(&key)
            .with_context(|| format!("Unexported BIOME_BINARY {spec}"))?;
        ensure!(
            target.starts_with("./")
                && !target.split('/').any(|p| p == ".." || p == "node_modules"),
            "Invalid native package export {target}"
        );
        return executable(&package.join(target));
    }
    file_or_directory(&package.join(rest.trim_start_matches('/')), 0)
}
pub(super) enum Tool {
    Typescript,
    Biome,
}
impl Tool {
    pub fn binary(&self, root: &Path) -> Result<PathBuf> {
        let (wrapper, stock, bin_name, name, relative) = match self {
            Self::Typescript => (
                "typescript",
                "bin/tsc",
                "tsc",
                format!("@typescript/typescript-darwin-{}", architecture()?),
                "lib/tsc",
            ),
            Self::Biome => (
                "@biomejs/biome",
                "bin/biome",
                "biome",
                format!("@biomejs/cli-darwin-{}", architecture()?),
                "biome",
            ),
        };
        let modules = root.join("node_modules");
        let entry = modules.join(".bin").join(bin_name);
        let dir = modules.join(wrapper);
        let shipped = dir.join(stock);
        if entry.is_file() {
            let same = shipped.is_file()
                && (entry.canonicalize()? == shipped.canonicalize()?
                    || (fs::metadata(&entry)?.len() == fs::metadata(&shipped)?.len()
                        && fs::read(&entry)? == fs::read(&shipped)?));
            if !same {
                return executable(&entry);
            }
        }
        let dir = dir
            .canonicalize()
            .with_context(|| format!("Missing installed package {wrapper}"))?;
        let wrapper_info: Value = serde_json::from_slice(&fs::read(dir.join("package.json"))?)?;
        ensure!(
            wrapper_info["name"] == wrapper,
            "Unexpected installed package for {wrapper}"
        );
        if matches!(self, Self::Biome)
            && let Some(v) = env::var_os("BIOME_BINARY").filter(|v| !v.is_empty())
        {
            return override_path(
                &dir.join("bin"),
                v.to_str().context("non-UTF-8 tool override")?,
            );
        }
        let path = installed(&dir, &name)?;
        let info: Value = serde_json::from_slice(&fs::read(path.join("package.json"))?)?;
        ensure!(
            info["name"] == name
                && info["version"].is_string()
                && info["version"] == wrapper_info["version"],
            "Installed {name} version does not match {wrapper}"
        );
        executable(&path.join(relative))
    }
}
