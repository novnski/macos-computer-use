//! One-shot, separately signed LaunchServices application. No engine or worker dependency.
#[cfg(target_os = "macos")]
mod apple_events;
#[cfg(target_os = "macos")]
mod execute;
#[cfg(target_os = "macos")]
mod output;

#[cfg(target_os = "macos")]
fn main() -> std::process::ExitCode {
    use std::{
        fs,
        os::unix::fs::{MetadataExt, OpenOptionsExt},
        path::PathBuf,
        sync::{
            Arc,
            atomic::{AtomicBool, AtomicUsize},
        },
        time::{Duration, Instant},
    };
    let args: Vec<_> = std::env::args().collect();
    let Some(index) = args.iter().position(|arg| arg == "--request") else {
        return std::process::ExitCode::from(64);
    };
    let Some(path) = args.get(index + 1) else {
        return std::process::ExitCode::from(64);
    };
    let directory = PathBuf::from(path);
    // LaunchServices gives the helper its own responsible process and grants. The request root
    // must be a real, owner-only directory, and request.json a single-link owner-only regular file.
    let valid = || -> std::io::Result<Vec<u8>> {
        let metadata = fs::symlink_metadata(&directory)?;
        if !directory.is_absolute()
            || !metadata.is_dir()
            || metadata.uid() != unsafe { libc::geteuid() }
            || metadata.mode() & 0o077 != 0
        {
            return Err(std::io::Error::other("unsafe request directory"));
        }
        let mut file = fs::OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW)
            .open(directory.join("request.json"))?;
        let metadata = file.metadata()?;
        if !metadata.is_file()
            || metadata.uid() != unsafe { libc::geteuid() }
            || metadata.mode() & 0o077 != 0
            || metadata.nlink() != 1
            || metadata.len() > 1_100_000
        {
            return Err(std::io::Error::other("unsafe request file"));
        }
        use std::io::Read;
        let mut bytes = Vec::new();
        file.read_to_end(&mut bytes)?;
        Ok(bytes)
    };
    let Ok(bytes) = valid() else {
        return std::process::ExitCode::from(65);
    };
    let Ok(request) = serde_json::from_slice::<serde_json::Value>(&bytes) else {
        return std::process::ExitCode::from(65);
    };
    let language = request["language"].as_str().unwrap_or("AppleScript");
    let source = request["source"].as_str().unwrap_or("");
    let pid = request["targetPid"].as_i64().unwrap_or(0);
    let timeout = request["timeoutMs"].as_u64().unwrap_or(10000);
    let maximum = request["maxOutputBytes"].as_u64().unwrap_or(65536);
    if !["AppleScript", "JavaScript"].contains(&language)
        || source.is_empty()
        || source.len() > 1_048_576
        || !(1..=i32::MAX as i64).contains(&pid)
        || !(100..=120000).contains(&timeout)
        || !(1024..=1048576).contains(&maximum)
    {
        return std::process::ExitCode::from(65);
    }
    let shared = Arc::new(output::Shared {
        directory: directory.clone(),
        started: Instant::now(),
        target: request["targetName"].as_str().unwrap_or("the app").into(),
        replied: AtomicBool::new(false),
        reply_finished: AtomicBool::new(false),
        delivered: AtomicUsize::new(0),
        refused: AtomicUsize::new(0),
    });
    if output::atomic(&directory, "pid", std::process::id().to_string().as_bytes()).is_err() {
        return std::process::ExitCode::from(73);
    }
    let watchdog = shared.clone();
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(timeout));
        watchdog.reply(serde_json::json!({"ok":false,"error":{"code":"script_timeout","message":"The script deadline expired. Observe before deciding; never replay an uncertain script.","details":{"outcome":if watchdog.delivered.load(std::sync::atomic::Ordering::Acquire)>0{"unknown"}else{"none"}}}}));
        std::process::exit(0);
    });
    objc2::rc::autoreleasepool(|_| execute::run(request, shared));
    std::process::ExitCode::SUCCESS
}
#[cfg(not(target_os = "macos"))]
fn main() -> std::process::ExitCode {
    std::process::ExitCode::from(78)
}
