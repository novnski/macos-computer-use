// Cargo admission and accounting shared by the standalone bootstrap and the guest developer driver.
mod backend;
mod fswalk;
mod process;
mod storage;
mod util;
use backend::Policy;
use std::{
    env,
    ffi::{OsStr, OsString},
    fs,
    io::Write,
    path::{Path, PathBuf},
    process::Command,
    time::Instant,
};
use util::{Result, require};

const HOOK_SOURCES: [&str; 2] = [
    "crates/mcu-staged-size/src/lib.rs",
    "crates/mcu-staged-size/src/main.rs",
];
fn hook(policy: &Policy) -> Result<(Command, util::Scratch, PathBuf)> {
    let root = &policy.stores.root;
    let target = root.join("target/debug");
    require(
        !root.join("target").is_symlink() && !target.is_symlink(),
        format!("Refusing symlink hook output: {}", target.display()),
    )?;
    fs::create_dir_all(&target)?;
    let tmp = util::Scratch::new(&target)?;
    let mut hashes = Vec::new();
    for name in ["rust-toolchain.toml", "scripts/mcu-cargo"]
        .into_iter()
        .chain(HOOK_SOURCES)
    {
        let data = fs::read(root.join(name))?;
        hashes.push(format!("{} *{name}", util::sha(&data)?));
        if name.ends_with(".rs") {
            fs::write(tmp.0.join(Path::new(name).file_name().unwrap()), &data)?;
        }
    }
    let rustc = util::which("rustc")
        .unwrap_or_else(|| env::home_dir().unwrap_or_default().join(".cargo/bin/rustc"));
    let mut c = Command::new(rustc);
    policy
        .configure(&mut c)
        .env("MCU_STAGED_SIZE_INPUTS", hashes.join("\n"))
        .args(["--edition=2024", "--crate-name=mcu_staged_size"])
        .arg(tmp.0.join("main.rs"))
        .arg("-o")
        .arg(tmp.0.join("mcu-staged-size-hook"));
    Ok((c, tmp, target.join("mcu-staged-size-hook")))
}
/// Pin the policy compiled into the invoking tool when a historical checkout
/// is built under a substituted Cargo guard. Unrelated app changes do not affect it.
pub fn fingerprint() -> Result<String> {
    let parts: &[&[u8]] = &[
        include_bytes!("lib.rs"),
        include_bytes!("backend.rs"),
        include_bytes!("storage.rs"),
        include_bytes!("fswalk.rs"),
        include_bytes!("process.rs"),
        include_bytes!("util.rs"),
    ];
    let mut hashes = String::new();
    for p in parts {
        hashes.push_str(&util::sha(p)?);
    }
    util::sha(hashes.as_bytes())
}

pub fn run(root: &Path, args: &[OsString]) -> Result<i32> {
    let root = backend::checkout(root)?;
    if args.is_empty() || args == [OsStr::new("--help")] {
        println!(
            "scripts/mcu-cargo build|check|clippy|fmt|metadata [Cargo args]\nscripts/mcu-cargo --status|--gc|build-staged-size\nPrivate targets, 8 GiB action cache, 32 GiB aggregate cap, 4 GiB reservation, 50 GiB free floor. See docs/features/rust-build-cache.md"
        );
        return Ok(0);
    }
    process::install()?;
    let policy = Policy::new(root, args)?;
    if args[0] == "--status" {
        println!("{}", policy.stores.snapshot(true)?.json);
        return Ok(0);
    }
    let started = Instant::now();
    let metadata = args[0] == "metadata";
    let Some(lock) = process::lock(&policy.stores, policy.wait, args, metadata)? else {
        return Ok(process::cancelled().map_or(75, |s| 128 + s));
    };
    let gc = args[0] == "--gc";
    if !policy.hook && !policy.fork && (policy.mode != "0" || gc) {
        policy.collect(gc)?;
    }
    let before = policy.stores.snapshot(true)?;
    if let Some(s) = process::cancelled() {
        return Ok(128 + s);
    }
    if gc {
        if policy.fork {
            println!(
                "Shared Cargo collects automatically after builds; no legacy mbx collection requested."
            );
        }
        println!("{}", before.json);
        return Ok(0);
    }
    if before.used.saturating_add(policy.stores.reserve) > storage::LIMIT
        || before.free < before.floor + policy.stores.reserve
    {
        eprintln!(
            "Build storage admission refused; inspect scripts/mcu-cargo --status; no targets deleted"
        );
        return Ok(75);
    }
    let compiles = ["build", "check", "clippy"].iter().any(|s| args[0] == *s);
    let cache = !policy.fork && policy.mbx.is_some() && policy.mode != "0" && compiles;
    if policy.fork {
        process::progress(
            metadata,
            &format!(
                "Using huacnlee/cargo; shared store: {}",
                policy.stores.shared.display()
            ),
        );
    } else if !cache && compiles {
        process::progress(
            metadata,
            "Using plain Cargo; shared compiler cache disabled or unavailable",
        );
    }
    let mut stage = None;
    let cmd = if policy.hook {
        let (cmd, tmp, to) = hook(&policy)?;
        stage = Some((tmp, to));
        cmd
    } else {
        let mut c = Command::new(if cache {
            policy.mbx.as_ref().unwrap()
        } else {
            &policy.cargo
        });
        policy.configure(&mut c).args(args);
        c
    };
    let mut outcome = process::supervise(&policy.stores, &lock, cmd)?;
    if !policy.hook
        && !policy.fork
        && policy.mode != "0"
        && let Err(e) = policy.collect(false)
    {
        if outcome.exit == 0 && process::cancelled().is_none() {
            return Err(e);
        }
        eprintln!("Post-build cache collection failed: {e}");
    }
    let after = policy.stores.snapshot(true)?;
    if after.used > storage::LIMIT || after.free < after.floor {
        outcome.violation = Some("Build ended above storage ceiling/free-space floor");
    }
    let backend = if policy.hook {
        "rustc"
    } else if policy.fork {
        "huacnlee/cargo"
    } else if cache {
        "mbx"
    } else {
        "cargo"
    };
    let report = format!(
        r#"{{"root":{},"args":{},"cache":{},"backend":"{backend}","wallMs":{},"exit":{},"violation":{},"before":{},"after":{}}}"#,
        util::path_json(&policy.stores.root),
        util::args_json(args),
        cache || policy.fork,
        started.elapsed().as_millis(),
        outcome.exit,
        outcome.violation.map_or("null".into(), util::quote),
        before.json,
        after.json
    );
    util::atomic(
        &policy.stores.common.join("mcu-build-last.json"),
        format!("{report}\n").as_bytes(),
    )?;
    if let Some(reason) = outcome.violation {
        eprintln!("{reason}");
        return Ok(75);
    }
    if let Some(s) = process::cancelled() {
        return Ok(128 + s);
    }
    if let Some((tmp, to)) = stage
        && outcome.exit == 0
    {
        fs::rename(tmp.0.join("mcu-staged-size-hook"), to)?;
    }
    Ok(if outcome.exit < 0 {
        128 - outcome.exit
    } else {
        outcome.exit
    })
}
pub fn dispatch(root: &Path, args: &[OsString]) -> i32 {
    let result = run(root, args);
    if let Some(s) = process::cancelled() {
        return 128 + s;
    }
    match result {
        Ok(code) => code,
        Err(e) => {
            let _ = writeln!(std::io::stderr(), "Cargo workflow: {e}");
            2
        }
    }
}
