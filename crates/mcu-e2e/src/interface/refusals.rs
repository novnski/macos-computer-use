//! Three installer refusals in an empty private HOME: checks 11 to 13 of
//! `e2e/cli-diagnostics.ts`, extracted so the `cli-diagnostics` entry runs them natively before
//! its remaining Bun part.
//!
//! Failure inventory: an assertion weakened or its code changed; a pass because a protection was
//! switched off; a refusal that comes from the signature check; a refusal that changes state; the
//! real HOME or a real worker touched; a stale launcher; checks depending on each other; a host
//! run, a hang, a failure that exits zero.
use super::cli::{capture, launcher, signature_kind};
use crate::guest;
use anyhow::{Result, ensure};
use serde_json::{Value, json};
use std::{
    env, fs,
    os::unix::fs::{MetadataExt, PermissionsExt},
    path::{Path, PathBuf},
    process::Command,
};

const SUITE: &str = "cli-install-refusals";
/// `sockaddr_un.sun_path` holds 104 bytes including its NUL.
const SOCKET_LIMIT: usize = 103;

/// One frozen assertion: the command must exit 1 with exactly this error code.
struct Case {
    check: &'static str,
    command: &'static str,
    /// `install` names a bundle path that does not exist.
    missing_source: bool,
    code: &'static str,
}

const CASES: [Case; 3] = [
    Case {
        check: "repair: rollback with no predecessor names that, not a raw I/O error",
        command: "rollback",
        missing_source: false,
        code: "rollback_unavailable",
    },
    Case {
        check: "repair: uninstall with nothing installed says so",
        command: "uninstall",
        missing_source: false,
        code: "not_installed",
    },
    Case {
        check: "repair: a missing install source says so",
        command: "install",
        missing_source: true,
        code: "install_source_missing",
    },
];

/// What a refused command may leave below HOME: only the installer's own lock file.
fn leftovers(home: &Path) -> Vec<String> {
    let mut found = Vec::new();
    for (directory, allowed) in [
        ("Applications", ".macos-computer-use-install.lock"),
        (".local/bin", ""),
    ] {
        if let Ok(entries) = fs::read_dir(home.join(directory)) {
            for entry in entries.flatten() {
                let name = entry.file_name().to_string_lossy().into_owned();
                if name != allowed {
                    found.push(format!("{directory}/{name}"));
                }
            }
        }
    }
    found
}

fn verify(root: &Path, checks: &mut Vec<Value>) -> Result<Value> {
    let app = env::var_os("MACOS_COMPUTER_USE_E2E_PRODUCT_APP_PATH")
        .filter(|path| !path.is_empty())
        .map_or_else(
            || root.join("build/macOS Computer Use Worker.app"),
            PathBuf::from,
        );
    let (mcu, launcher_sha256) = launcher(&app)?;
    let signature = signature_kind(&app);
    // `/tmp` keeps the socket path short; the directory itself is owner-only.
    let private = tempfile::Builder::new()
        .prefix("mcu-r")
        .tempdir_in("/tmp")?;
    fs::set_permissions(private.path(), fs::Permissions::from_mode(0o700))?;
    let top = private.path().canonicalize()?;
    let metadata = fs::metadata(&top)?;
    ensure!(
        metadata.uid() == unsafe { libc::geteuid() } && metadata.mode() & 0o077 == 0,
        "expected an owned private directory"
    );
    let home = top.join("home");
    fs::create_dir(&home)?;
    let socket = top.join("y.sock");
    let engine_socket = PathBuf::from(format!("{}.engine", socket.display()));
    ensure!(
        engine_socket.as_os_str().len() <= SOCKET_LIMIT,
        "socket path exceeds the sockaddr limit"
    );
    let mut state_changed = Vec::new();
    for case in &CASES {
        // The frozen launch environment for a CLI command, and nothing else.
        let mut command = Command::new(&mcu);
        command.arg(case.command);
        if case.missing_source {
            command.arg(home.join("missing.app"));
        }
        command
            .arg("--json")
            .current_dir(root)
            .env_clear()
            .env("PATH", "/usr/bin:/bin:/usr/sbin:/sbin")
            .env("HOME", &home)
            .env("MACOS_COMPUTER_USE_GATEWAY_DIR", home.join("gateway"))
            .env("MACOS_COMPUTER_USE_E2E_VM", "1")
            .env("MACOS_COMPUTER_USE_E2E_RUNTIME", "rust")
            .env("MACOS_COMPUTER_USE_APP_PATH", &app)
            .env("MACOS_COMPUTER_USE_SOCKET_PATH", &socket)
            .env("MACOS_COMPUTER_USE_ENGINE_SOCKET", &engine_socket)
            .env("MACOS_COMPUTER_USE_RUST_CONNECTED_SERVER", "1")
            .env("MACOS_COMPUTER_USE_MIGRATION_PROBE", "0");
        let out = capture(&mut command)?;
        let reply: Value = serde_json::from_str(out.stdout.trim()).unwrap_or(Value::Null);
        let code = reply["error"]["code"].as_str();
        let passed = out.code == Some(1) && code == Some(case.code);
        eprintln!("{} {}", if passed { "✓" } else { "✗" }, case.check);
        checks.push(json!({
            "check": case.check,
            "passed": passed,
            "command": case.command,
            "exit": out.code,
            "code": code,
            "expectedCode": case.code,
        }));
        let left = leftovers(&home);
        if !left.is_empty()
            || fs::symlink_metadata(&socket).is_ok()
            || fs::symlink_metadata(&engine_socket).is_ok()
        {
            state_changed.push(json!({"after": case.command, "leftovers": left}));
        }
    }
    private.close()?;
    Ok(json!({
        "launcherSha256": launcher_sha256,
        "bundleSignature": signature,
        "stateChanged": state_changed,
    }))
}

/// Run against the bundle under `root/build`, or the bundle the product override names.
pub(super) fn run(root: &Path) -> Result<()> {
    guest::require_vm(SUITE)?;
    let dir = guest::artifact_dir(root, SUITE)?;
    let mut checks = Vec::new();
    let verdict = verify(root, &mut checks);
    let clean = verdict.as_ref().is_ok_and(|context| {
        context["stateChanged"]
            .as_array()
            .is_some_and(|rows| rows.is_empty())
    });
    let passed =
        clean && checks.len() == CASES.len() && checks.iter().all(|row| row["passed"] == true);
    let report = json!({
        "suite": SUITE,
        "outcome": if passed { "passed" } else { "failed" },
        "source": "e2e/cli-diagnostics.ts checks 11 to 13 at c65e63ee",
        "checks": checks,
        "context": verdict.as_ref().ok(),
        "error": verdict.as_ref().err().map(|error| format!("{error:#}")),
        "protections": "standard bundle as built; no grant switch, private engine or settings domain reaches a child",
    });
    guest::publish(&dir, &report)?;
    println!(
        "{SUITE} {}: {}",
        report["outcome"].as_str().unwrap_or("failed"),
        dir.display()
    );
    verdict?;
    ensure!(passed, "{SUITE} recorded a failed check or a state change");
    Ok(())
}
