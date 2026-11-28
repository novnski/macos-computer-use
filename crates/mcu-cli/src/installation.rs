use crate::{Failure, Result, arguments::Arguments, runtime};
use serde_json::{Value, json};
use std::{
    fs,
    os::unix::{
        fs::{MetadataExt, OpenOptionsExt, symlink},
        io::AsRawFd,
    },
    path::{Path, PathBuf},
    time::{Duration, Instant},
};

#[path = "installation_recovery.rs"]
mod recovery;
pub use recovery::state;
use recovery::{default_destination, recover};

const BUNDLE: &str = "dev.novnski.macos-computer-use.worker";
const HELPER: &str = "Contents/Helpers/macOS Computer Use Scripts.app";
fn str_path(path: &Path) -> Result<&str> {
    path.to_str()
        .ok_or_else(|| Failure::usage("Path is not valid UTF-8"))
}
fn requirement(app: &Path) -> Result<String> {
    runtime::command(
        "/usr/bin/codesign",
        &["--verify", "--deep", "--strict", str_path(app)?],
    )?;
    let output = runtime::command("/usr/bin/codesign", &["-d", "-r-", str_path(app)?])?;
    let requirement = output
        .lines()
        // codesign prefixes the implicit cdhash requirement of an ad-hoc bundle with "# ".
        // Recognize that specific spelling only to return the existing ad-hoc refusal below.
        .find(|line| {
            line.starts_with("designated =>") || line.starts_with("# designated => cdhash ")
        })
        .ok_or_else(|| {
            Failure::new(
                "signature_invalid",
                "Bundle has no designated requirement",
                1,
            )
        })?;
    if requirement.contains("cdhash") {
        return Err(Failure::new(
            "signature_adhoc",
            "Install requires a certificate signature to preserve privacy identity",
            1,
        ));
    }
    Ok(requirement.into())
}
fn verify(app: &Path, rust_required: bool) -> Result<(String, String)> {
    verify_package(app, rust_required, false)
}
fn verify_package(
    app: &Path,
    rust_required: bool,
    allow_unlisted: bool,
) -> Result<(String, String)> {
    if fs::symlink_metadata(app)?.file_type().is_symlink() {
        return Err(Failure::new(
            "unsafe_installation",
            "Application path must not be a symlink",
            1,
        ));
    }
    if runtime::plist(app, "CFBundleIdentifier")? != BUNDLE {
        return Err(Failure::new(
            "unrelated_application",
            "Refusing to replace an unrelated application",
            1,
        ));
    }
    if rust_required {
        crate::package_inventory::check(app, allow_unlisted)?;
    }
    let worker = requirement(app)?;
    let helper = app.join(HELPER);
    if runtime::plist(&helper, "CFBundleIdentifier")? != "dev.novnski.macos-computer-use.scripts" {
        return Err(Failure::new(
            "signature_invalid",
            "Scripts helper identity is incorrect",
            1,
        ));
    }
    let helper = requirement(&helper)?;
    if rust_required {
        for binary in [
            "mcu",
            "mcu-server",
            "mcu-gateway",
            "mcu-substitution-guard",
            "macos-computer-use-worker",
        ] {
            if !app.join("Contents/MacOS").join(binary).is_file() {
                return Err(Failure::new(
                    "runtime_missing",
                    format!("Rust runtime component {binary} is missing"),
                    1,
                ));
            }
        }
    }
    Ok((worker, helper))
}
fn lifecycle(action: &str, expected: Option<uuid::Uuid>) -> Result<Option<Value>> {
    if std::os::unix::net::UnixStream::connect(runtime::socket_path()).is_err() {
        return Ok(None);
    }
    let mut wire = json!({"method":"lifecycle","action":action});
    if action == "shutdown_if_idle" {
        let status = crate::readiness::control(
            &runtime::socket_path(),
            json!({"method":"lifecycle","action":"status"}),
            Duration::from_secs(2),
        )?;
        let instance = status["instanceId"]
            .as_str()
            .filter(|value| uuid::Uuid::parse_str(value).is_ok())
            .ok_or_else(|| {
                Failure::new(
                    "lifecycle_unavailable",
                    "Worker did not report a valid process instance identity",
                    1,
                )
            })?;
        if expected.is_some_and(|expected| uuid::Uuid::parse_str(instance).ok() != Some(expected)) {
            return Err(Failure::new(
                "lifecycle_instance_mismatch",
                "Worker instance changed; no shutdown was sent",
                1,
            ));
        }
        wire["expectedInstanceId"] = json!(instance);
    }
    let state = crate::readiness::control(&runtime::socket_path(), wire, Duration::from_secs(2))?;
    if action == "shutdown_if_idle"
        && (state["busy"] != false
            || state["pendingCaptureConfirmation"] != false
            || state["stopping"] != true
            || state["accepted"] != true)
    {
        return Err(Failure::new(
            "worker_busy",
            "Worker refused idle shutdown; installation is unchanged. Finish pending work before updating.",
            1,
        ));
    }
    Ok(Some(state))
}
fn stop(expected: Option<&str>) -> Result<bool> {
    let expected = expected
        .map(|value| {
            uuid::Uuid::parse_str(value)
                .map_err(|_| Failure::usage("--expected-instance must be a UUID"))
        })
        .transpose()?;
    let state = lifecycle("shutdown_if_idle", expected)?;
    if let Some(state) = state {
        let pid = state["pid"]
            .as_i64()
            .filter(|pid| *pid > 0 && *pid <= i64::from(i32::MAX))
            .ok_or_else(|| {
                Failure::new(
                    "worker_identity_unverified",
                    "Accepted shutdown did not identify its process",
                    1,
                )
            })? as i32;
        let start = Instant::now();
        while std::os::unix::net::UnixStream::connect(runtime::socket_path()).is_ok()
            || process_alive(pid)
        {
            if start.elapsed() > Duration::from_secs(15) {
                return Err(Failure::new(
                    "worker_shutdown_timeout",
                    "Worker did not stop; installation is unchanged",
                    1,
                ));
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        return Ok(true);
    }
    Ok(false)
}
fn process_alive(pid: i32) -> bool {
    #[cfg(target_os = "macos")]
    {
        // SAFETY: proc_bsdinfo is a plain C data buffer; proc_pidinfo only reads process metadata.
        let mut info: libc::proc_bsdinfo = unsafe { std::mem::zeroed() };
        let size = std::mem::size_of::<libc::proc_bsdinfo>();
        let count = unsafe {
            libc::proc_pidinfo(
                pid,
                libc::PROC_PIDTBSDINFO,
                0,
                (&raw mut info).cast(),
                size as i32,
            )
        };
        if count == size as i32 && info.pbi_status == libc::SZOMB {
            return false;
        }
    }
    // Signal zero is a read-only existence probe. Permission errors never prove owner exit.
    let result = unsafe { libc::kill(pid, 0) };
    result == 0 || std::io::Error::last_os_error().raw_os_error() != Some(libc::ESRCH)
}
struct Lock(fs::File);
struct StageCleanup(PathBuf);
impl Drop for StageCleanup {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}
impl Lock {
    fn acquire(parent: &Path) -> Result<Self> {
        let file = fs::OpenOptions::new()
            .create(true)
            .truncate(false)
            .read(true)
            .write(true)
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW)
            .open(parent.join(".macos-computer-use-install.lock"))?;
        let meta = file.metadata()?;
        if !meta.is_file()
            || meta.uid() != unsafe { libc::geteuid() }
            || meta.mode() & 0o777 != 0o600
            || meta.nlink() != 1
        {
            return Err(Failure::new(
                "unsafe_installation",
                "Unsafe installer lock",
                1,
            ));
        }
        if unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } != 0 {
            return Err(Failure::new(
                "install_busy",
                "Another installation is in progress",
                1,
            ));
        }
        let current = fs::symlink_metadata(parent.join(".macos-computer-use-install.lock"))?;
        if !current.is_file() || current.dev() != meta.dev() || current.ino() != meta.ino() {
            return Err(Failure::new(
                "unsafe_installation",
                "Installer lock path changed while acquiring admission",
                1,
            ));
        }
        Ok(Self(file))
    }
}
impl Drop for Lock {
    fn drop(&mut self) {
        unsafe { libc::flock(self.0.as_raw_fd(), libc::LOCK_UN) };
    }
}
fn link(destination: &Path) -> Result<Value> {
    let directory = runtime::home().join(".local/bin");
    fs::create_dir_all(&directory)?;
    let path = directory.join("mcu");
    let target = destination.join("Contents/MacOS/mcu");
    if let Ok(metadata) = fs::symlink_metadata(&path) {
        if !metadata.file_type().is_symlink() || fs::read_link(&path)? != target {
            return Err(Failure::new(
                "unrelated_cli",
                "~/.local/bin/mcu already belongs to another installation; bundle was installed, CLI link was left unchanged",
                1,
            ));
        }
        return Ok(json!({"path":path,"action":"unchanged"}));
    }
    symlink(&target, &path)?;
    Ok(json!({"path":path,"action":"create"}))
}
fn not_found(error: std::io::Error, code: &str, message: String) -> Failure {
    if error.kind() == std::io::ErrorKind::NotFound {
        Failure::new(code, message, 1)
    } else {
        error.into()
    }
}
pub fn run(args: &Arguments) -> Result<Value> {
    if args.command == "stop" {
        return Ok(json!({"stopped":stop(args.text("expected-instance"))?}));
    }
    let destination = args
        .text("destination")
        .map(PathBuf::from)
        .unwrap_or_else(default_destination);
    if !destination.is_absolute() || destination.extension().is_none_or(|ext| ext != "app") {
        return Err(Failure::usage(
            "--destination must be an absolute .app path",
        ));
    }
    let parent = destination
        .parent()
        .ok_or_else(|| Failure::usage("Destination has no parent"))?;
    fs::create_dir_all(parent)?;
    let _lock = Lock::acquire(parent)?;
    let rollback = parent.join(".macos-computer-use-rollback.app");
    recover(parent, &destination, &rollback)?;
    if args.command == "restart" {
        let running = stop(None)?;
        drop(_lock);
        runtime::launch(&runtime::app_path())?;
        return Ok(json!({"restarted":true,"previouslyRunning":running}));
    }
    if args.command == "uninstall" {
        if fs::symlink_metadata(&destination).is_err() {
            return Err(Failure::new(
                "not_installed",
                format!("Nothing is installed at {}", destination.display()),
                1,
            ));
        }
        verify(&destination, false)?;
        if rollback.exists() {
            verify(&rollback, false)?;
        }
        stop(None)?;
        let path = runtime::home().join(".local/bin/mcu");
        if fs::read_link(&path).is_ok_and(|target| target == destination.join("Contents/MacOS/mcu"))
        {
            fs::remove_file(path)?;
        }
        fs::remove_dir_all(&destination)?;
        if rollback.exists() {
            fs::remove_dir_all(&rollback)?;
        }
        return Ok(json!({"uninstalled":destination,"userDataPreserved":true}));
    }
    let source = if args.command == "rollback" {
        rollback.clone()
    } else {
        args.positional
            .first()
            .map(PathBuf::from)
            .unwrap_or_else(|| {
                if args.command == "install" {
                    runtime::enclosing_app().unwrap_or_else(runtime::app_path)
                } else {
                    runtime::app_path()
                }
            })
    };
    let source = source.canonicalize().map_err(|error| {
        if args.command == "rollback" {
            not_found(
                error,
                "rollback_unavailable",
                "No previous version is kept here; nothing was changed".into(),
            )
        } else {
            not_found(
                error,
                "install_source_missing",
                format!("Source app {} does not exist", source.display()),
            )
        }
    })?;
    // The source is canonical, so compare it through a resolved parent. Every other use keeps the
    // caller's spelling: the journal and CLI link compare against it on later runs.
    let same_path = source
        == parent.canonicalize()?.join(
            destination
                .file_name()
                .ok_or_else(|| Failure::usage("Destination has no name"))?,
        );
    // Only an app that is already installed may predate the inventory.
    let installed_predecessor =
        args.command == "rollback" || (args.command == "repair" && same_path);
    let source_identity = verify_package(&source, true, installed_predecessor)?;
    if destination.exists() && verify(&destination, false)? != source_identity {
        return Err(Failure::new(
            "signing_identity_changed",
            "Worker or Scripts signing identity changed. Use the original certificate to preserve privacy grants.",
            1,
        ));
    }
    if args.command == "repair" && same_path {
        let cli = link(&destination)?;
        let restarted = args.flag("restart");
        if restarted {
            stop(None)?;
        }
        let reply = json!({"repaired":destination,"cli":cli,"restarted":restarted,"buildId":runtime::bundle_build_id(&destination)?,"sourceBuildId":runtime::plist(&destination,"MacOSComputerUseBuildID")?});
        drop(_lock);
        if restarted {
            runtime::launch(&destination)?;
        }
        return Ok(reply);
    }
    if same_path {
        return Err(Failure::usage(
            "Source and destination are the same; use repair",
        ));
    }
    let stage = parent.join(format!(
        ".macos-computer-use-stage-{}.app",
        uuid::Uuid::new_v4()
    ));
    fs::create_dir(&stage)?;
    let _stage_cleanup = StageCleanup(stage.clone());
    runtime::command("/usr/bin/ditto", &[str_path(&source)?, str_path(&stage)?])?;
    if let Err(error) = verify_package(&stage, true, installed_predecessor) {
        let _ = fs::remove_dir_all(&stage);
        return Err(error);
    }
    let was_running = match stop(None) {
        Ok(value) => value,
        Err(error) => {
            let _ = fs::remove_dir_all(&stage);
            return Err(error);
        }
    };
    let retired = parent.join(format!(
        ".macos-computer-use-retired-{}.app",
        uuid::Uuid::new_v4()
    ));
    let journal = parent.join(".macos-computer-use-install.json");
    // Refuse a damaged predecessor before the journal exists; nothing has moved yet.
    let had_rollback = rollback.exists();
    if had_rollback {
        verify(&rollback, false)?;
    }
    runtime::atomic_file(
        &journal,
        &serde_json::to_vec(
            &json!({"destination":destination,"stage":stage.file_name().and_then(std::ffi::OsStr::to_str),"retired":retired.file_name().and_then(std::ffi::OsStr::to_str),"installedPredecessor":installed_predecessor}),
        )?,
        false,
    )?;
    // A failed move restores what moved. The journal goes only when every restore worked, so the
    // next run still recovers a partly restored directory. Only a fully restored installation
    // restarts the worker this command stopped; a partial one waits for `mcu repair`.
    let undo = |error: std::io::Error, restored: bool| -> Failure {
        let failure = Failure::from(error);
        if !restored {
            return failure;
        }
        let _ = fs::remove_file(&journal);
        if !was_running || !destination.exists() {
            return failure;
        }
        match runtime::launch(&destination) {
            Ok(()) => failure,
            Err(launch) => Failure::new(
                &failure.code,
                format!(
                    "{}; the restored worker did not restart: {}",
                    failure.message, launch.message
                ),
                failure.exit,
            ),
        }
    };
    // Keep one complete predecessor. Stage is fully verified before either installed path moves.
    // There is no request queue in this transaction, so restart and rollback cannot replay input.
    if had_rollback && let Err(error) = fs::rename(&rollback, &retired) {
        return Err(undo(error, true));
    }
    let had_destination = destination.exists();
    if had_destination && let Err(error) = fs::rename(&destination, &rollback) {
        return Err(undo(
            error,
            !had_rollback || fs::rename(&retired, &rollback).is_ok(),
        ));
    }
    if let Err(error) = fs::rename(&stage, &destination) {
        let restored = (!had_destination || fs::rename(&rollback, &destination).is_ok())
            && (!had_rollback || fs::rename(&retired, &rollback).is_ok());
        return Err(undo(error, restored));
    }
    if had_rollback {
        fs::remove_dir_all(retired)?;
    }
    fs::remove_file(journal)?;
    // A foreign CLI link is reported only after the worker this command stopped is running again.
    let cli = link(&destination);
    let build_id = runtime::bundle_build_id(&destination)?;
    let source_build_id = runtime::plist(&destination, "MacOSComputerUseBuildID")?;
    drop(_lock);
    if was_running || args.flag("restart") {
        runtime::launch(&destination)?;
    }
    let cli = cli?;
    Ok(
        json!({"installed":destination,"buildId":build_id,"sourceBuildId":source_build_id,"rollback":if had_destination{Some(rollback)}else{None},"restarted":was_running||args.flag("restart"),"cli":cli}),
    )
}
