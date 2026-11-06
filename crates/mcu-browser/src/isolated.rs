//! Fresh, owner-private Chrome for Testing profiles. No user profile is ever opened.
use crate::{BrowserControl, BrowserEndpoint, BrowserError};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use serde::{Deserialize, Serialize};
use std::{
    fs::{self, OpenOptions},
    io::Write,
    os::{
        fd::AsRawFd,
        unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt},
    },
    path::{Path, PathBuf},
    process::{Command, Stdio},
    time::Duration,
};
const MARKER: &str = "macos-computer-use-isolated.json";
#[derive(Serialize, Deserialize)]
struct Marker {
    #[serde(alias = "taskId")]
    task_id: String,
    #[serde(alias = "ownerPid")]
    owner: u32,
    #[serde(default, alias = "chromePid")]
    chrome: u32,
}
pub(crate) struct Profile {
    pub path: PathBuf,
    pub task: String,
    disarmed: bool,
    resource: Option<std::sync::Arc<crate::resources::ServerLease>>,
}
fn root() -> PathBuf {
    std::env::var_os("MACOS_COMPUTER_USE_ISOLATED_ROOT")
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            PathBuf::from(std::env::var_os("HOME").unwrap_or_default())
                .join("Library/Caches/macos-computer-use/isolated-profiles")
        })
}
fn private(path: &Path) -> bool {
    path.symlink_metadata()
        .is_ok_and(|m| m.is_dir() && m.uid() == unsafe { libc::geteuid() } && m.mode() & 0o077 == 0)
}
fn alive(pid: u32) -> bool {
    i32::try_from(pid).is_ok_and(|pid| {
        pid > 0
            && (unsafe { libc::kill(pid, 0) } == 0
                || std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM))
    })
}
fn command(pid: u32) -> String {
    Command::new("/bin/ps")
        .args(["-ww", "-o", "command=", "-p", &pid.to_string()])
        .output()
        .ok()
        .filter(|r| r.status.success())
        .map(|r| String::from_utf8_lossy(&r.stdout).trim().to_owned())
        .unwrap_or_default()
}
pub(crate) fn cleanup(path: &Path, task: Option<&str>) -> bool {
    if path.join(crate::resource_marker::MARKER).exists() {
        return false;
    }
    let base = root();
    if !private(&base)
        || fs::canonicalize(&base).ok().as_ref() != Some(&base)
        || path.parent() != Some(base.as_path())
        || !private(path)
    {
        return false;
    }
    let marker = path.join(MARKER);
    let Ok(m) = marker.symlink_metadata() else {
        return false;
    };
    if !m.is_file()
        || m.uid() != unsafe { libc::geteuid() }
        || m.mode() & 0o077 != 0
        || m.len() > 4096
    {
        return false;
    }
    let Ok(bytes) = fs::read(&marker) else {
        return false;
    };
    let Ok(info) = serde_json::from_slice::<Marker>(&bytes) else {
        return false;
    };
    if task != Some(info.task_id.as_str()) && alive(info.owner) {
        return false;
    }
    if alive(info.chrome) {
        let needle = format!("--user-data-dir={}", path.display());
        if !command(info.chrome).contains(&format!("{needle} --")) {
            return false;
        }
        unsafe {
            libc::kill(info.chrome as i32, libc::SIGTERM);
        }
        for _ in 0..50 {
            if !alive(info.chrome) {
                break;
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        if alive(info.chrome) && command(info.chrome).contains(&format!("{needle} --")) {
            unsafe {
                libc::kill(info.chrome as i32, libc::SIGKILL);
            }
        }
        for _ in 0..20 {
            if !alive(info.chrome) {
                break;
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        if alive(info.chrome) {
            return false;
        }
    }
    fs::remove_dir_all(path).is_ok()
}
impl Drop for Profile {
    fn drop(&mut self) {
        if self.disarmed {
            return;
        }
        if let Some(resource) = &self.resource {
            resource.retire();
        } else {
            crate::isolated_cleanup::schedule(self.path.clone(), self.task.clone());
        }
    }
}
impl Profile {
    pub(crate) async fn close(mut self) -> Result<(), BrowserError> {
        if let Some(resource) = &self.resource {
            self.disarmed = true;
            resource.retire();
            return resource.wait(std::time::Duration::from_secs(20)).await;
        }
        crate::isolated_cleanup::schedule(self.path.clone(), self.task.clone());
        let result = crate::isolated_cleanup::wait(Some(&self.path), Duration::from_secs(8)).await;
        self.disarmed = true;
        result
    }
}

fn executable() -> Option<PathBuf> {
    if let Some(path) = std::env::var_os("MACOS_COMPUTER_USE_CHROME_FOR_TESTING") {
        return PathBuf::from(path).is_file().then(|| {
            PathBuf::from(
                std::env::var_os("MACOS_COMPUTER_USE_CHROME_FOR_TESTING").expect("configured"),
            )
        });
    }
    let cache = PathBuf::from(std::env::var_os("HOME")?).join("Library/Caches/ms-playwright");
    let mut versions = fs::read_dir(&cache)
        .ok()?
        .flatten()
        .filter_map(|e| {
            let name = e.file_name().into_string().ok()?;
            Some((
                name.strip_prefix("chromium-")?.parse::<u64>().ok()?,
                e.path(),
            ))
        })
        .collect::<Vec<_>>();
    versions.sort_by_key(|(n, _)| std::cmp::Reverse(*n));
    for (_, version) in versions {
        for folder in ["chrome-mac-arm64", "chrome-mac", "chrome-mac-x64"] {
            let p = version
                .join(folder)
                .join("Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing");
            if p.is_file() {
                return Some(p);
            }
        }
    }
    None
}
fn quote(path: &Path) -> String {
    format!("'{}'", path.to_string_lossy().replace('\'', "'\\''"))
}
/// A signed app keeps its executables in `Contents/MacOS` and the extension under
/// `Contents/Resources/mcp`. Only a development directory holds them side by side.
fn extension_directory(executables: &Path) -> PathBuf {
    let bundled = executables.file_name() == Some(std::ffi::OsStr::new("MacOS"));
    match executables.parent() {
        Some(contents)
            if bundled && contents.file_name() == Some(std::ffi::OsStr::new("Contents")) =>
        {
            contents.join("Resources/mcp/extension")
        }
        _ => executables.join("extension"),
    }
}
fn write(path: &Path, bytes: &[u8], mode: u32) -> std::io::Result<()> {
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(mode)
        .custom_flags(libc::O_NOFOLLOW)
        .open(path)?;
    file.write_all(bytes)?;
    file.sync_all()
}
fn prepare(
    task: &str,
    cancellation: &tokio_util::sync::CancellationToken,
    deadline: std::time::Instant,
    resources: std::sync::Arc<crate::resources::ResourceManager>,
) -> Result<Profile, BrowserError> {
    let check = || {
        if cancellation.is_cancelled() {
            Err(BrowserError::Cancelled)
        } else if std::time::Instant::now() >= deadline {
            Err(BrowserError::Timeout)
        } else {
            Ok(())
        }
    };
    check()?;
    let fail = || {
        BrowserError::Unavailable("isolated browser requires built Rust native host/extension and installed Chrome for Testing".into())
    };
    let chrome = executable().ok_or_else(fail)?;
    let dist = std::env::var_os("MACOS_COMPUTER_USE_DIST_DIR")
        .map(PathBuf::from)
        .or_else(|| {
            std::env::current_exe()
                .ok()?
                .parent()
                .map(Path::to_path_buf)
        })
        .ok_or_else(fail)?;
    let host = dist.join("mcu-browser-host");
    let extension = extension_directory(&dist);
    if !host.is_file() {
        return Err(fail());
    }
    let manifest: serde_json::Value =
        serde_json::from_slice(&fs::read(extension.join("manifest.json")).map_err(|_| fail())?)
            .map_err(|_| fail())?;
    let key = STANDARD
        .decode(manifest["key"].as_str().ok_or_else(fail)?)
        .map_err(|_| fail())?;
    let digest = crate::hash::sha256(&key);
    let extension_id = digest
        .bytes()
        .take(32)
        .map(|b| char::from(b'a' + if b <= b'9' { b - b'0' } else { b - b'a' + 10 }))
        .collect::<String>();
    let base = root();
    if !base.is_absolute() {
        return Err(fail());
    }
    fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(&base)
        .map_err(|_| fail())?;
    if !private(&base) || fs::canonicalize(&base).ok().as_ref() != Some(&base) {
        return Err(fail());
    }
    let lock = OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(false)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(base.join(".launch-lock"))
        .map_err(|_| fail())?;
    let metadata = lock.metadata().map_err(|_| fail())?;
    if !metadata.is_file()
        || metadata.uid() != unsafe { libc::geteuid() }
        || metadata.mode() & 0o077 != 0
        || metadata.nlink() != 1
    {
        return Err(fail());
    }
    if unsafe { libc::flock(lock.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } != 0 {
        return Err(BrowserError::Busy);
    }
    let entries = fs::read_dir(&base)
        .map_err(|_| fail())?
        .flatten()
        .take(64)
        .filter(|e| e.path().join(MARKER).exists())
        .collect::<Vec<_>>();
    for entry in &entries {
        check()?;
        cleanup(&entry.path(), None);
    }
    if entries.iter().filter(|e| e.path().exists()).count() >= 4 {
        return Err(BrowserError::Operation {
            code: "isolated_browser_limit".into(),
            uncertain: false,
        });
    }
    let path = base.join(uuid::Uuid::new_v4().to_string());
    fs::DirBuilder::new()
        .mode(0o700)
        .create(&path)
        .map_err(|_| fail())?;
    let marker = Marker {
        task_id: task.into(),
        owner: std::process::id(),
        chrome: 0,
    };
    write(
        &path.join(MARKER),
        &serde_json::to_vec(&marker).map_err(|_| fail())?,
        0o600,
    )
    .map_err(|_| fail())?;
    let mut profile = Profile {
        path: path.clone(),
        task: task.into(),
        disarmed: false,
        resource: None,
    };
    crate::isolated_cleanup::owned(&path);
    let resource = resources.reserve(
        format!("profile:{}", path.display()),
        task.into(),
        mcu_engine::SessionResourceKind::IsolatedBrowser,
        Some(path.clone()),
        None,
    )?;
    profile.resource = Some(resource.clone());
    let _launch = resource.begin_write()?;
    fs::DirBuilder::new()
        .mode(0o700)
        .create(path.join("NativeMessagingHosts"))
        .map_err(|_| fail())?;
    let launcher = path.join("native-host");
    let script = format!(
        "#!/bin/sh\nexport MACOS_COMPUTER_USE_ISOLATED_PROFILE={}\nexport MACOS_COMPUTER_USE_ISOLATED_TASK='{}'\nexec {} \"$@\"\n",
        quote(&path),
        task,
        quote(&host)
    );
    write(&launcher, script.as_bytes(), 0o700).map_err(|_| fail())?;
    let native = serde_json::json!({"name":"dev.novnski.macos_computer_use","description":"Isolated Rust browser bridge","path":launcher,"type":"stdio","allowed_origins":[format!("chrome-extension://{extension_id}/")]});
    write(
        &path.join("NativeMessagingHosts/dev.novnski.macos_computer_use.json"),
        &serde_json::to_vec(&native).map_err(|_| fail())?,
        0o600,
    )
    .map_err(|_| fail())?;
    // The marker exists before spawn so every failure leaves a safely sweepable directory.
    fs::DirBuilder::new()
        .mode(0o700)
        .create(path.join("Default"))
        .map_err(|_| fail())?;
    let prefs = serde_json::json!({"download":{"default_directory":path.join("downloads"),"prompt_for_download":false},"savefile":{"default_directory":path.join("downloads")}});
    write(
        &path.join("Default/Preferences"),
        prefs.to_string().as_bytes(),
        0o600,
    )
    .map_err(|_| fail())?;
    check()?;
    resources.recheck(&resource)?;
    let mut resource_marker = resource.marker()?;
    resource_marker.launch_phase = "launching".into();
    resource_marker.chrome_executable = Some(fs::canonicalize(&chrome).map_err(|_| fail())?);
    crate::resource_marker::write(&resource_marker)?;
    let mut child = {
        use std::os::unix::process::CommandExt;
        let mut command = Command::new(chrome);
        command.process_group(0);
        command
    }
    .arg(format!("--user-data-dir={}", path.display()))
    .args([
        "--headless",
        "--disable-field-trial-config",
        "--use-mock-keychain",
        "--password-store=basic",
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-sync",
        "--disable-default-apps",
        "--disable-component-update",
        "--disable-background-networking",
        "--mute-audio",
        "--disk-cache-size=33554432",
        "--media-cache-size=33554432",
        "--window-size=1280,800",
    ])
    .arg(format!(
        "--disable-extensions-except={}",
        extension.display()
    ))
    .arg(format!("--load-extension={}", extension.display()))
    .arg("about:blank")
    .stdin(Stdio::null())
    .stdout(Stdio::null())
    .stderr(Stdio::null())
    .spawn()
    .map_err(|_| fail())?;
    let child_pid = child.id();
    std::thread::Builder::new()
        .name("isolated-browser-reaper".into())
        .spawn(move || {
            let _ = child.wait();
        })
        .map_err(|_| {
            BrowserError::Uncertain(
                "Chrome reaper could not start; independent cleanup required".into(),
            )
        })?;
    let chrome_identity = mcu_engine::process_owner_identity(child_pid as i32).map_err(|_| {
        BrowserError::Uncertain(
            "Chrome was spawned but its process identity was not confirmed".into(),
        )
    })?;
    resource_marker.chrome_owner = Some(chrome_identity);
    resource_marker.chrome_group = Some(child_pid as i32);
    resource_marker.launch_phase = "spawned".into();
    crate::resource_marker::write(&resource_marker)?;
    let info = Marker {
        chrome: child_pid,
        ..marker
    };
    let bytes = serde_json::to_vec(&info).map_err(|_| fail())?;
    let marker_path = path.join(MARKER);
    let updated = (|| {
        let mut file = OpenOptions::new()
            .write(true)
            .truncate(true)
            .custom_flags(libc::O_NOFOLLOW)
            .open(marker_path)?;
        file.write_all(&bytes)?;
        file.sync_all()
    })();
    if updated.is_err() {
        resource.retire();
        return Err(fail());
    }
    check()?;
    crate::profile_budget::start(path, task.into());
    Ok(profile)
}
pub(crate) async fn launch(
    task: String,
    control: &BrowserControl,
    resources: std::sync::Arc<crate::resources::ResourceManager>,
) -> Result<(Profile, BrowserEndpoint), BrowserError> {
    let until = std::time::Instant::now() + control.deadline.min(Duration::from_secs(20));
    let cancellation = control.cancellation.clone();
    let launch = crate::isolated_cleanup::Launch::begin();
    let profile = tokio::task::spawn_blocking(move || {
        let _launch = launch;
        prepare(&task, &cancellation, until, resources)
    })
    .await
    .map_err(|_| BrowserError::Uncertain("isolated launch worker failed".into()))??;
    let deadline = tokio::time::Instant::from_std(until);
    loop {
        if control.cancellation.is_cancelled() {
            return Err(BrowserError::Cancelled);
        }
        if tokio::time::Instant::now() >= deadline {
            return Err(BrowserError::Unavailable(
                "isolated extension did not register within startup budget".into(),
            ));
        }
        if let Some(endpoint) = crate::discover(&profile.task).await.into_iter().find(|e| {
            e.isolated
                .as_ref()
                .is_some_and(|i| Path::new(&i.profile) == profile.path)
        }) {
            return Ok((profile, endpoint));
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}
