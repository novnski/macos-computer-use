use crate::{
    storage::{CACHE_LIMIT, GIB, Stores, size},
    util::{self, Result},
};
use std::{
    env,
    ffi::{OsStr, OsString},
    os::unix::ffi::OsStrExt,
    path::{Path, PathBuf},
    process::Command,
    time::Duration,
};

// Decode only the typed fields used by the guard. Supervise the platform decoder
// like Cargo and mbx; a stalled process must not hold the queue indefinitely.
fn field(bytes: &[u8], key: &str, ty: &str) -> Result<String> {
    let tmp = util::Scratch::new(&env::temp_dir())?;
    let input = tmp.0.join("metadata.json");
    std::fs::write(&input, bytes)?;
    util::line(crate::process::helper(
        Command::new("/usr/bin/plutil")
            .args(["-extract", key, "raw", "-expect", ty, "-o", "-"])
            .arg(input),
    )?)
}
pub struct Policy {
    pub stores: Stores,
    pub wait: Duration,
    pub hook: bool,
    pub mode: String,
    pub cargo: PathBuf,
    pub mbx: Option<PathBuf>,
    pub fork: bool,
    environment: Vec<(OsString, OsString)>,
}
fn number(key: &str, default: f64, min: f64, max: f64) -> Result<f64> {
    let n = match env::var(key) {
        Ok(s) => s.trim().parse::<f64>()?,
        Err(env::VarError::NotPresent) => default,
        Err(e) => return Err(e.into()),
    };
    util::require(
        n.is_finite() && (min..=max).contains(&n),
        format!("{key} must be finite and between {min} and {max}"),
    )?;
    Ok(n)
}
pub fn checkout(root: &Path) -> Result<PathBuf> {
    let root = root.canonicalize()?;
    util::require(
        util::path_from_git(&util::git(&root, &["rev-parse", "--show-toplevel"])?) == root,
        "Cargo wrapper must live in the Git worktree root/scripts",
    )?;
    Ok(root)
}
impl Policy {
    pub fn new(root: PathBuf, args: &[OsString]) -> Result<Self> {
        let command = &args[0];
        let hook = args == [OsStr::new("build-staged-size")];
        util::require(
            hook || args == [OsStr::new("--gc")]
                || args == [OsStr::new("--status")]
                || ["build", "check", "clippy", "fmt", "metadata"]
                    .iter()
                    .any(|s| command == s),
            "Use build/check/clippy/fmt/metadata; run fixtures and E2Es in a VM",
        )?;
        let mode = env::var("MCU_BUILD_CACHE").unwrap_or_else(|_| "auto".into());
        util::require(
            matches!(mode.as_str(), "0" | "1" | "auto"),
            "MCU_BUILD_CACHE must be auto, 0, or 1",
        )?;
        let wait = Duration::from_secs_f64(number("MCU_BUILD_WAIT_SECONDS", 900., 0., 3600.)?);
        let reserve = (number("MCU_BUILD_RESERVE_GIB", 4., 0.25, 16.)? * GIB as f64) as u64;
        for name in [
            "CARGO_TARGET_DIR",
            "CARGO_BUILD_TARGET_DIR",
            "CARGO_BUILD_BUILD_DIR",
        ] {
            util::require(
                env::var_os(name).is_none_or(|s| s.is_empty()),
                format!("Unset {name}; mutable outputs must stay in this checkout target/"),
            )?;
        }
        for arg in args.iter().take_while(|a| *a != "--") {
            let a = arg.to_string_lossy();
            for flag in [
                "--target-dir",
                "--build-dir",
                "--config",
                "--manifest-path",
                "--out-dir",
                "--artifact-dir",
            ] {
                util::require(
                    a != flag && !a.strip_prefix(flag).is_some_and(|s| s.starts_with('=')),
                    format!("Path/config override is outside the build budget: {a}"),
                )?;
            }
        }
        let common = root
            .join(util::path_from_git(&util::git(
                &root,
                &["rev-parse", "--git-common-dir"],
            )?))
            .canonicalize()?;
        let identity = util::sha(common.as_os_str().as_bytes())?;
        let home = env::home_dir().ok_or("missing home directory")?;
        let mut base = home.join("Library/Caches/macos-computer-use");
        if base.is_symlink() {
            util::require(
                base.try_exists()?,
                format!("Cache volume is unavailable: {}", base.display()),
            )?;
            base = base.canonicalize()?;
            util::require(
                !base.starts_with(&root),
                "The shared cache root must be outside the checkout",
            )?;
        }
        let cache = base.join("rust").join(&identity[..16]);
        for p in cache.ancestors() {
            util::require(
                !p.is_symlink(),
                format!("Refusing symlink cache ancestor: {}", p.display()),
            )?;
        }
        let link = env::var_os("CARGO_HOME")
            .map_or_else(|| home.join(".cargo"), PathBuf::from)
            .join("targets");
        util::require(
            !link.is_symlink() || link.try_exists()?,
            format!(
                "Shared Cargo store unavailable; mount its volume: {}",
                link.display()
            ),
        )?;
        let shared = util::resolved(&root.join(link))?;
        let mut cargo = util::which("cargo").unwrap_or_else(|| home.join(".cargo/bin/cargo"));
        let installed_fork = !hook
            && cargo.try_exists()?
            && util::line(crate::process::helper(
                Command::new(&cargo).arg("--version").current_dir(&root),
            )?)?
            .contains("huacnlee/cargo");
        let fork = installed_fork && mode == "auto";
        let mut vars: std::collections::BTreeMap<_, _> = env::vars_os()
            .filter(|(k, _)| {
                !k.as_bytes().starts_with(b"MBX_")
                    && k != "RUSTC_WRAPPER"
                    && k != "RUSTC_WORKSPACE_WRAPPER"
            })
            .collect();
        if installed_fork && !fork {
            cargo = PathBuf::from(util::line(crate::process::helper(
                Command::new("rustup")
                    .args(["which", "cargo"])
                    .current_dir(&root),
            )?)?);
            let path = env::join_paths(
                std::iter::once(cargo.parent().ok_or("invalid cargo path")?.to_owned())
                    .chain(env::split_paths(&env::var_os("PATH").unwrap_or_default())),
            )?;
            vars.insert("PATH".into(), path);
        }
        let mbx = util::which("mbx").or_else(|| {
            let p = home.join(".local/bin/mbx");
            p.is_file().then_some(p)
        });
        util::require(
            hook || mode != "1" || mbx.is_some(),
            "mbx 1.26.0 is required but unavailable; see the Rust cache guide",
        )?;
        if fork {
            vars.remove(OsStr::new("CARGO_TARGET_DIR"));
            vars.remove(OsStr::new("CARGO_BUILD_BUILD_DIR"));
        } else {
            for k in ["CARGO_TARGET_DIR", "CARGO_BUILD_BUILD_DIR"] {
                vars.insert(k.into(), root.join("target").into_os_string());
            }
        }
        vars.insert("MBX_CACHE_DIR".into(), cache.clone().into_os_string());
        for (k, v) in [
            ("INCREMENTAL", "true"),
            ("SHARE_WORKSPACE_ROOT", "false"),
            ("SHARE_OUT_DIR", "false"),
            ("TARGET_VIEWS", "0"),
            ("RESTORE_HARDLINK", "0"),
            ("LEARNED_INCREMENTAL", "0"),
            ("SEED_INCREMENTAL", "0"),
            ("LINKER", "system"),
            ("SAVINGS", "plain"),
            ("GC_MAX_SIZE", "8GiB"),
            ("GC_AUTO", "false"),
            ("REMOTE_URL", ""),
            ("DISPLAY", "plain"),
            ("TARGET_MAX_AGE", "none"),
            ("TARGET_MAX_SIZE", "none"),
            ("GC_INCREMENTAL_MAX_AGE", "none"),
            ("GC_INCREMENTAL_MAX_SIZE", "none"),
            ("GC_MAX_TOTAL_SIZE", "none"),
            ("GC_MIN_FREE_SIZE", "none"),
        ] {
            vars.insert(format!("MBX_{k}").into(), v.into());
        }
        let mut p = Self {
            stores: Stores {
                root,
                common,
                cache,
                shared,
                project_shared: None,
                reserve,
            },
            wait,
            hook,
            mode,
            cargo,
            mbx,
            fork,
            environment: vars.into_iter().collect(),
        };
        if fork {
            let data = crate::process::helper(p.configure(Command::new(&p.cargo).args([
                "metadata",
                "--no-deps",
                "--format-version",
                "1",
                "--locked",
            ])))?;
            let project = util::resolved(Path::new(&field(&data, "build_directory", "string")?))?;
            util::require(
                project.starts_with(&p.stores.shared),
                format!(
                    "Unexpected shared Cargo build directory: {}",
                    project.display()
                ),
            )?;
            p.stores.project_shared = Some(project);
        }
        Ok(p)
    }
    pub fn configure<'a>(&self, c: &'a mut Command) -> &'a mut Command {
        c.current_dir(&self.stores.root)
            .env_clear()
            .envs(self.environment.iter().cloned())
    }
    fn stats(&self, mbx: &Path) -> Result<u64> {
        let data = crate::process::helper(
            self.configure(Command::new(mbx).args(["cache", "stats", "--json"])),
        )?;
        let store = field(&data, "store", "string")?;
        util::require(
            util::resolved(Path::new(&store))? == self.stores.cache.join("actions"),
            "Unexpected mbx store or size accounting",
        )?;
        Ok(field(&data, "total_bytes", "integer")?.parse()?)
    }
    pub fn collect(&self, force: bool) -> Result<()> {
        let Some(mbx) = &self.mbx else {
            return util::require(
                size(&self.stores.cache)? <= CACHE_LIMIT,
                "Oversized cache requires mbx 1.26.0 for safe collection",
            );
        };
        let version = util::line(crate::process::helper(
            self.configure(Command::new(mbx).arg("--version")),
        )?)?;
        util::require(
            version == "mbx 1.26.0",
            format!("Unverified cache version: {version}; use MCU_BUILD_CACHE=0"),
        )?;
        if self.stats(mbx)? > CACHE_LIMIT || force {
            let data = crate::process::helper(self.configure(Command::new(mbx).args([
                "gc",
                "--max-size",
                "8GiB",
                "--json",
            ])))?;
            util::atomic(&self.stores.common.join("mcu-cache-last-gc.json"), &data)?;
            util::require(
                self.stats(mbx)? <= CACHE_LIMIT,
                "Cache remains oversized after collection; build not admitted",
            )?;
        }
        Ok(())
    }
}
