//! Client and skill installers through the bundled `mcu` in a private HOME, ported statement by
//! statement from `e2e/rust-distribution-installers.ts`.
//!
//! Failure inventory: client comments/other servers/env lost, corrupt files overwritten, dry-run
//! writes, repeated installs churn backups, symlink target overwritten, skill frontmatter lost.
//! Port: an assertion dropped or reordered, a host run, a stale launcher, non-JSON output read
//! as a pass, a loose exit or type comparison, the test-grant switch reaching a child, a hung
//! command, a failure that exits zero.
mod steps;

use super::cli::{WITHHELD, capture, launcher};
use crate::guest;
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::{
    env, fs,
    path::{Path, PathBuf},
    process::Command,
};

const SUITE: &str = "rust-distribution-installers";
const REPEAT: &str = "MACOS_COMPUTER_USE_E2E_VM=1 ./dist/mcu-dev e2e rust-distribution-installers";

struct Session<'a> {
    root: &'a Path,
    cli: PathBuf,
    home: PathBuf,
    codex_home: PathBuf,
    claude_home: PathBuf,
    transcript: Vec<Value>,
    checks: Vec<String>,
}

impl Session<'_> {
    /// One real CLI process. The reply must be JSON and the exit code the expected one.
    fn run(&mut self, executable: &Path, args: &[&str], expected: i32) -> Result<Value> {
        let mut command = Command::new(executable);
        command
            .args(args)
            .arg("--json")
            .current_dir(self.root)
            .env("HOME", &self.home)
            .env("CODEX_HOME", &self.codex_home)
            .env("CLAUDE_CONFIG_DIR", &self.claude_home)
            .env("XDG_CONFIG_HOME", self.home.join(".config"));
        for name in WITHHELD {
            command.env_remove(name);
        }
        let out = capture(&mut command)?;
        let shown = args.join(" ");
        let result: Value = serde_json::from_str(&out.stdout).with_context(|| {
            format!("{shown}: reply is not JSON: {} {}", out.stdout, out.stderr)
        })?;
        self.transcript
            .push(json!({"args": args, "exit": out.code, "result": result, "stderr": out.stderr}));
        ensure!(
            out.code == Some(expected),
            "{shown}: {} {}",
            out.stdout,
            out.stderr
        );
        Ok(result["data"].clone())
    }

    fn mcu(&mut self, args: &[&str], expected: i32) -> Result<Value> {
        let cli = self.cli.clone();
        self.run(&cli, args, expected)
    }

    fn passed(&mut self, check: &str) {
        eprintln!("✓ {check}");
        self.checks.push(check.to_owned());
    }
}

fn read(path: impl AsRef<Path>) -> Result<String> {
    let path = path.as_ref();
    fs::read_to_string(path).with_context(|| format!("read {}", path.display()))
}

fn seed(path: &Path, text: &str) -> Result<()> {
    fs::create_dir_all(path.parent().context("seed path has no parent")?)?;
    Ok(fs::write(path, text)?)
}

fn is_link(path: &Path) -> Result<bool> {
    Ok(fs::symlink_metadata(path)
        .with_context(|| format!("stat {}", path.display()))?
        .file_type()
        .is_symlink())
}

/// A reply field that must name a path.
fn path_of(value: &Value, what: &str) -> Result<PathBuf> {
    value
        .as_str()
        .filter(|text| !text.is_empty())
        .map(PathBuf::from)
        .with_context(|| format!("{what} names no path"))
}

/// Run against the bundle under `root/build`, or the bundle the caller names.
pub(super) fn run(root: &Path) -> Result<()> {
    guest::require_vm(SUITE)?;
    let dir = guest::artifact_dir(root, SUITE)?;
    let candidate = env::var_os("MACOS_COMPUTER_USE_RUST_DISTRIBUTION_APP")
        .filter(|path| !path.is_empty())
        .map_or_else(
            || root.join("build/macOS Computer Use Worker.app"),
            PathBuf::from,
        );
    // As in the frozen suite, the HOME is a fresh temporary directory. Here it is also removed.
    let private = tempfile::Builder::new()
        .prefix("mcu-installers-")
        .tempdir()?;
    let home = private.path().to_owned();
    let mut session = Session {
        root,
        cli: candidate.join("Contents/MacOS/mcu"),
        codex_home: home.join(".codex"),
        claude_home: home.clone(),
        home,
        transcript: Vec::new(),
        checks: Vec::new(),
    };
    let mut launcher_sha256 = None;
    let verdict = (|| -> Result<()> {
        launcher_sha256 = Some(launcher(&candidate)?.1);
        steps::clients(&mut session)?;
        steps::refusals(&mut session)?;
        steps::preserved_fields(&mut session)?;
        steps::overrides(&mut session)?;
        steps::package_cache(&mut session, &dir, &candidate)?;
        steps::skills(&mut session)?;
        ensure!(
            fs::read_dir(&session.home)?.next().is_some(),
            "the private HOME is empty"
        );
        Ok(())
    })();
    // The copied bundle served one refusal. It is not evidence and is not exported.
    let _ = fs::remove_dir_all(dir.join("_npx"));
    let failure = verdict.as_ref().err().map(|error| format!("{error:#}"));
    let report = json!({
        "ok": failure.is_none(),
        "outcome": if failure.is_none() { "passed" } else { "failed" },
        "suite": SUITE,
        "candidate": candidate,
        "launcherSha256": launcher_sha256,
        "home": session.home,
        "checks": session.checks,
        "failure": failure,
        "transcript": session.transcript,
        "repeat": REPEAT,
    });
    guest::publish(&dir, &report)?;
    private.close()?;
    println!(
        "{SUITE} {}: {}",
        report["outcome"].as_str().unwrap_or("failed"),
        dir.display()
    );
    verdict
}
