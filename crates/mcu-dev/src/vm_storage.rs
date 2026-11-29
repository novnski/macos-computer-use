//! Read-only disk ownership, Tart inventory and readiness for the VM coordinator.
use anyhow::{Context, Result, ensure};
use serde::Serialize;
use serde_json::{Value, json};
use std::{
    env,
    ffi::{CString, OsStr},
    fs, io,
    mem::MaybeUninit,
    os::unix::{ffi::OsStrExt, fs::MetadataExt},
    path::{Path, PathBuf},
    process::Command,
    thread,
    time::Duration,
};

const GIB: u64 = 1 << 30;
const SCOPES: [(&str, &str, &str, u64); 8] = [
    (
        "artifacts",
        "evidence",
        "pinned; archive before retirement",
        32,
    ),
    (
        "research",
        "research evidence",
        "pinned; archive before retirement",
        8,
    ),
    (
        "build",
        "build products and scratch",
        "preserve produced evidence; private checkout",
        8,
    ),
    (
        "dist",
        "built distribution",
        "preserve provenance before retirement",
        4,
    ),
    (
        "node_modules",
        "dependencies",
        "reproducible; Bun copy-on-write",
        8,
    ),
    (
        "eval/node_modules",
        "dependencies",
        "reproducible; Bun copy-on-write",
        8,
    ),
    (
        "eval/.venv-osworld",
        "prepared benchmark environment",
        "pinned environment owner",
        4,
    ),
    (
        "eval/vendor",
        "benchmark catalog",
        "pinned prepared input",
        2,
    ),
];

fn read(command: &mut Command, seconds: u64) -> Result<super::build_process::Output> {
    super::build_process::capture_readonly(
        command.env_remove("ANTHROPIC_API_KEY"),
        Duration::from_secs(seconds),
    )
}
fn output(command: &mut Command, seconds: u64, label: &str) -> Result<Vec<u8>> {
    let result = read(command, seconds).with_context(|| format!("starting {label}"))?;
    ensure!(
        result.code == 0,
        "{label}: {}",
        String::from_utf8_lossy(&result.stderr).trim()
    );
    Ok(result.stdout)
}
pub(super) fn git(root: &Path, args: &[&str]) -> Result<Vec<u8>> {
    output(
        Command::new("git").arg("-C").arg(root).args(args),
        30,
        "Git worktree query",
    )
}
pub(super) fn worktrees(root: &Path) -> Result<Vec<PathBuf>> {
    let data = git(root, &["worktree", "list", "--porcelain", "-z"])?;
    Ok(data
        .split(|b| *b == 0)
        .filter_map(|line| line.strip_prefix(b"worktree "))
        .map(|p| PathBuf::from(OsStr::from_bytes(p)))
        .collect())
}
/// Whether `path` resolves to an entry, following links like `Path::try_exists`.
/// A regular file in a parent position cannot hold the entry, so that also reads
/// as absent. Every other failure is still reported.
pub(super) fn present(path: &Path) -> io::Result<bool> {
    match fs::metadata(path) {
        Ok(_) => Ok(true),
        Err(e)
            if matches!(
                e.kind(),
                io::ErrorKind::NotFound | io::ErrorKind::NotADirectory
            ) =>
        {
            Ok(false)
        }
        Err(e) => Err(e),
    }
}
fn allocation(path: &Path) -> Result<u64> {
    if !present(path)? {
        return Ok(0);
    }
    let m = fs::symlink_metadata(path)?;
    if m.is_symlink() {
        return Ok(m.len());
    }
    // One du per scope preserves hard-link deduplication within, but never across, budgets.
    let bytes = output(Command::new("du").arg("-sk").arg(path), 60, "du")?;
    std::str::from_utf8(&bytes)
        .ok()
        .and_then(|s| s.split_whitespace().next())
        .and_then(|s| s.parse::<u64>().ok())
        .and_then(|kib| kib.checked_mul(1024))
        .filter(|n| *n < 1 << 53)
        .with_context(|| format!("Cannot account for storage: {}", path.display()))
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Row {
    path: PathBuf,
    owner: &'static str,
    policy: &'static str,
    bytes: u64,
    limit_bytes: u64,
    shared: bool,
}
#[derive(Serialize)]
struct Ownership {
    rows: Vec<Row>,
    problems: Vec<String>,
}
fn ownership(roots: &[PathBuf]) -> Result<Ownership> {
    let mut rows: Vec<_> = roots
        .iter()
        .flat_map(|root| {
            SCOPES.map(|(name, owner, policy, limit)| Row {
                path: root.join(name),
                owner,
                policy,
                limit_bytes: limit * GIB,
                bytes: 0,
                shared: false,
            })
        })
        .collect();
    // Keep report and error order stable while overlapping independent filesystem scans.
    let workers = thread::available_parallelism()
        .map_or(1, usize::from)
        .min(4);
    let sizes = thread::scope(|s| {
        let tasks: Vec<_> = (0..workers)
            .map(|i| {
                let work = rows.iter().skip(i).step_by(workers);
                s.spawn(move || work.map(|r| allocation(&r.path)).collect::<Vec<_>>())
            })
            .collect();
        tasks
            .into_iter()
            .map(|t| {
                t.join()
                    .map_err(|_| anyhow::anyhow!("storage scan interrupted"))
            })
            .collect::<Result<Vec<_>>>()
    })?;
    let mut sizes: Vec<_> = sizes.into_iter().map(Vec::into_iter).collect();
    let mut totals = indexmap::IndexMap::new();
    for (index, row) in rows.iter_mut().enumerate() {
        row.bytes = sizes[index % workers]
            .next()
            .context("missing storage measurement")??;
        let (bytes, _) = totals.entry(row.owner).or_insert((0u64, row.limit_bytes));
        *bytes = bytes
            .checked_add(row.bytes)
            .context("storage total overflow")?;
    }
    let problems=totals.into_iter().filter(|(_, (used,limit))|used>limit).map(|(owner,(_,limit))|format!("{owner} exceeds aggregate {} GiB budget; preserve/archive evidence before continuing",limit/GIB)).collect();
    Ok(Ownership { rows, problems })
}
pub(super) fn check(root: &Path) -> Result<()> {
    let result = ownership(&worktrees(root)?)?;
    ensure!(result.problems.is_empty(), "{}", result.problems.join("; "));
    println!("{}", serde_json::to_string(&result)?);
    Ok(())
}
struct Machines {
    inventory: Vec<Value>,
    allocated_bytes: u64,
    free_bytes: u64,
    budget_gi_b: u64,
    reserve_gi_b: u64,
    problems: Vec<String>,
}
pub(super) fn inventory() -> Result<Vec<Value>> {
    let data = output(
        Command::new("tart").args(["list", "--format", "json"]),
        10,
        "tart inventory failed",
    )?;
    Ok(serde_json::from_slice(&data)?)
}
fn machines(version: &str) -> Result<Machines> {
    let inventory = inventory()?;
    let home = env::var_os("TART_HOME")
        .map(PathBuf::from)
        .or_else(|| env::home_dir().map(|p| p.join(".tart")))
        .context("missing Tart home")?
        .canonicalize()?;
    let allowed = format!("mcu-macos-{version}");
    let mut allocated = 0u64;
    let mut unexpected = Vec::new();
    for row in &inventory {
        let name = row["Name"].as_str().context("missing Tart VM name")?;
        if name.starts_with("mcu-") {
            ensure!(
                Path::new(name).file_name() == Some(OsStr::new(name)),
                "invalid Tart VM name"
            );
            if name != allowed {
                unexpected.push(name);
            }
            let disk = home.join("vms").join(name).join("disk.img");
            let blocks = fs::metadata(&disk)
                .with_context(|| format!("accounting for {}", disk.display()))?
                .blocks();
            allocated = allocated
                .checked_add(blocks.checked_mul(512).context("VM disk size overflow")?)
                .context("VM disk total overflow")?;
        }
    }
    let name = CString::new(home.as_os_str().as_bytes())?;
    let mut stat = MaybeUninit::<libc::statfs>::uninit();
    if unsafe { libc::statfs(name.as_ptr(), stat.as_mut_ptr()) } != 0 {
        return Err(io::Error::last_os_error().into());
    }
    let stat = unsafe { stat.assume_init() };
    let free = stat
        .f_bavail
        .checked_mul(u64::from(stat.f_bsize))
        .context("VM volume size overflow")?;
    let mut problems = Vec::new();
    if !unexpected.is_empty() {
        problems.push(format!(
            "Redundant project VM(s): {}",
            unexpected.join(", ")
        ));
    }
    if allocated > 250 * GIB {
        problems.push("Project VM disks exceed the 250 GiB storage budget; prune guest-generated data in place".into());
    }
    if free < 50 * GIB {
        problems
            .push("Less than 50 GiB free on the VM volume; reclaim storage before testing".into());
    }
    Ok(Machines {
        inventory,
        allocated_bytes: allocated,
        free_bytes: free,
        budget_gi_b: 250,
        reserve_gi_b: 50,
        problems,
    })
}
pub(super) fn check_target(version: &str, vm: &str) -> Result<()> {
    let allowed = format!("mcu-macos-{version}");
    ensure!(
        vm == allowed || vm == version,
        "Unmanaged VM {vm}. Use one of {version}; duplicate/golden/feature VMs are forbidden."
    );
    let status = machines(version)?;
    ensure!(status.problems.is_empty(), "{}", status.problems.join("; "));
    let other: Vec<_> = status
        .inventory
        .iter()
        .filter(|r| r["State"] == "running")
        .filter_map(|r| r["Name"].as_str())
        .filter(|name| *name != vm)
        .collect();
    ensure!(
        other.is_empty(),
        "Stop the existing VM first: {}. Only one VM may run.",
        other.join(", ")
    );
    println!("{}", json!({"vm":allowed,"ready":true}));
    Ok(())
}
fn compiler(root: &Path) -> Result<Value> {
    let measured = read(
        Command::new(env::current_exe()?)
            .current_dir(root)
            .args(["cargo", "--source-checkout"])
            .arg(root)
            .args(["--", "--status"]),
        60,
    );
    let result = match measured {
        Ok(result) => result,
        Err(error) if super::build_process::cancellation().is_some() => return Err(error),
        Err(error) => return Ok(json!({"unavailable":format!("{error:#}")})),
    };
    if result.code == 0 {
        return Ok(serde_json::from_slice(&result.stdout)?);
    }
    let text = String::from_utf8_lossy(&result.stderr);
    let end = text.chars().count().saturating_sub(2000);
    Ok(json!({"unavailable":text.chars().skip(end).collect::<String>()}))
}
fn measured(result: Result<Value>, problems: &mut Vec<String>) -> Value {
    match result {
        Ok(value) => value,
        Err(e) => {
            let failure = format!("Error: {e:#}");
            problems.push(failure.clone());
            json!({"failure":failure})
        }
    }
}
pub(super) fn overview(root: &Path, version: &str, roots: &[PathBuf]) -> Result<Value> {
    let state = env::home_dir()
        .context("missing home directory")?
        .join("Library/Caches/mcu-vm");
    let (mut owned, compiler, machines) = thread::scope(|scope| -> Result<_> {
        let vm_task = scope.spawn(|| machines(version));
        let compiler_task = scope.spawn(|| compiler(root));
        let owned = ownership(roots)?;
        let compiler = compiler_task
            .join()
            .map_err(|_| anyhow::anyhow!("compiler status interrupted"))??;
        let machines = vm_task
            .join()
            .map_err(|_| anyhow::anyhow!("Tart inventory interrupted"))??;
        Ok((owned, compiler, machines))
    })?;
    let path = state.join(format!("mcu-macos-{version}/out"));
    let mut artifact = measured(
        mcu_artifacts::output_capacity(&path)
            .map(|c| json!({"payloadBytes":c.payload_bytes,"metadataBytes":c.metadata_bytes})),
        &mut owned.problems,
    );
    artifact["version"] = json!(version);
    artifact["path"] = json!(path);
    let sessions = measured(
        mcu_artifacts::session_capacity(&state.join("sessions")).map(|n| json!({"sessionBytes":n})),
        &mut owned.problems,
    );
    let latest = state.join("last-result.json");
    let latest: Value = if latest.try_exists()? {
        serde_json::from_slice(&fs::read(latest)?)?
    } else {
        Value::Null
    };
    let mut problems = machines.problems.clone();
    problems.extend(owned.problems.iter().cloned());
    let legacy = root.join("artifacts/vm");
    let budget = json!({
        "rows": owned.rows,
        "problems": owned.problems,
        "legacyExports": {
            "path": legacy,
            "bytes": allocation(&legacy)?,
            "policy": "pinned historical evidence; included in checkout artifacts budget",
        },
    });
    let mut preserved = Vec::new();
    for name in [
        "mcu-macos-14",
        "mcu-macos-15",
        "mcu-macos-26",
        "mcu-macos-27",
        "mcu-macos-27b",
    ] {
        let dir = state.join(name).join("out");
        if dir.try_exists()? {
            preserved.push(dir);
        }
    }
    let next = if problems.is_empty() {
        json!(["bun run vm verify --plan", "bun run vm maintain --plan"])
    } else {
        json!(problems)
    };
    let report = json!({
        "version": 1,
        "repository": root,
        "worktrees": roots,
        "inventory": machines.inventory,
        "allocatedBytes": machines.allocated_bytes,
        "freeBytes": machines.free_bytes,
        "budgetGiB": machines.budget_gi_b,
        "reserveGiB": machines.reserve_gi_b,
        "problems": problems,
        "preservedLegacyScopes": preserved,
        "legacyPolicy": "Loose historical evidence is pinned outside new export quotas. New exports use only bounded object stores; retired VM names cannot receive new sessions.",
        "ownership": budget,
        "compiler": compiler,
        "artifacts": [artifact],
        "sessions": sessions,
        "latest": latest,
        "nextActions": next,
    });
    Ok(report)
}
pub(super) fn status(root: &Path, version: &str) -> Result<()> {
    println!(
        "{}",
        serde_json::to_string_pretty(&overview(root, version, &worktrees(root)?)?)?
    );
    Ok(())
}
