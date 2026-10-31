use crate::{Failure, Result, arguments::Arguments};
use mcu_engine::{
    EngineRequest, EngineResponse, EngineService, EngineSocketClient, RequestControl,
};
use mcu_protocol::{Outcome, TraceContext};
use serde_json::{Value, json};
use std::{
    env, fs,
    path::{Path, PathBuf},
    process::Command,
    time::{Duration, Instant},
};

pub fn home() -> PathBuf {
    env::var_os("HOME").map(PathBuf::from).unwrap_or_default()
}
pub fn socket_path() -> PathBuf {
    env::var_os("MACOS_COMPUTER_USE_ENGINE_SOCKET")
        .map(PathBuf::from)
        .unwrap_or_else(mcu_engine::default_engine_socket)
}
pub fn enclosing_app() -> Option<PathBuf> {
    let executable = env::current_exe().ok()?.canonicalize().ok()?;
    executable
        .ancestors()
        .find(|path| path.extension().is_some_and(|ext| ext == "app"))
        .map(Path::to_path_buf)
}
pub fn app_path() -> PathBuf {
    env::var_os("MACOS_COMPUTER_USE_WORKER_APP")
        .or_else(|| env::var_os("MACOS_COMPUTER_USE_APP_PATH"))
        .map(PathBuf::from)
        .or_else(enclosing_app)
        .unwrap_or_else(|| home().join("Applications/macOS Computer Use Worker.app"))
}
pub fn sibling(name: &str) -> Result<PathBuf> {
    let executable = env::current_exe()?.canonicalize()?;
    let parent = executable
        .parent()
        .ok_or_else(|| Failure::new("runtime_missing", "Executable has no parent", 1))?;
    let path = parent.join(name);
    if path.is_file() {
        Ok(path)
    } else {
        Err(Failure::new(
            "runtime_missing",
            format!("Missing Rust runtime {}", path.display()),
            1,
        ))
    }
}
pub fn resources() -> Result<PathBuf> {
    if let Some(app) = enclosing_app() {
        return Ok(app.join("Contents/Resources/mcp"));
    }
    let exe = env::current_exe()?.canonicalize()?;
    let parent = exe
        .parent()
        .ok_or_else(|| Failure::new("runtime_missing", "Missing executable parent", 1))?;
    for candidate in [parent.to_path_buf(), parent.join("../dist")] {
        if candidate.join("extension/manifest.json").is_file()
            && candidate
                .join("skills/macos-computer-use/SKILL.md")
                .is_file()
        {
            return Ok(candidate);
        }
    }
    Err(Failure::new(
        "runtime_missing",
        "Extension and skill resources are missing beside the Rust runtime",
        1,
    ))
}
pub fn command(program: &str, args: &[&str]) -> Result<String> {
    let output = Command::new(program).args(args).output()?;
    let text = format!(
        "{}{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    if !output.status.success() {
        return Err(Failure::new(
            "command_failed",
            format!("{program}: {}", text.trim()),
            1,
        ));
    }
    Ok(text)
}
pub fn plist(path: &Path, key: &str) -> Result<String> {
    command(
        "/usr/bin/plutil",
        &[
            "-extract",
            key,
            "raw",
            "-o",
            "-",
            path.join("Contents/Info.plist")
                .to_str()
                .ok_or_else(|| Failure::usage("Invalid bundle path"))?,
        ],
    )
    .map(|text| text.trim().into())
}
pub fn launch(app: &Path) -> Result<()> {
    if !app.is_dir() {
        return Err(Failure::new(
            "worker_missing",
            format!("Worker app missing: {}", app.display()),
            2,
        ));
    }
    let mut arguments = vec![
        "-g".to_string(),
        "-a".to_string(),
        app.to_str()
            .ok_or_else(|| Failure::usage("Invalid app path"))?
            .to_string(),
    ];
    // LaunchServices does not inherit the calling shell's product overrides automatically.
    // Pass only this product's namespace, never arbitrary shell credentials or environment.
    for (key, value) in env::vars().filter(|(key, _)| key.starts_with("MACOS_COMPUTER_USE_")) {
        arguments.extend(["--env".into(), format!("{key}={value}")]);
    }
    let borrowed: Vec<_> = arguments.iter().map(String::as_str).collect();
    command("/usr/bin/open", &borrowed)?;
    let started = Instant::now();
    while started.elapsed() < Duration::from_secs(15) {
        if std::os::unix::net::UnixStream::connect(socket_path()).is_ok() {
            return Ok(());
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    Err(Failure::new(
        "worker_unreachable",
        "Worker did not become reachable after launch",
        2,
    ))
}

pub struct Worker {
    client: EngineSocketClient,
    session: String,
}
impl Worker {
    pub fn connect(args: &Arguments) -> Result<Self> {
        if std::os::unix::net::UnixStream::connect(socket_path()).is_err() {
            if args.flag("no-launch") {
                return Err(Failure::new(
                    "worker_unreachable",
                    "Worker is not reachable; --no-launch prevented launch",
                    2,
                ));
            }
            launch(&app_path())?;
        }
        Ok(Self {
            client: EngineSocketClient::new(socket_path()),
            session: format!("cli-{}", uuid::Uuid::new_v4()),
        })
    }
    pub fn request(&self, request: EngineRequest, mutation: bool) -> Result<EngineResponse> {
        let control = RequestControl::with_timeout_for_session(
            Duration::from_secs(120),
            self.session.clone(),
        );
        self.client.handle_controlled(request,TraceContext::root().with_benchmark_env(),control).map_err(|error| {
            let unknown=error.outcome()==Outcome::Unknown || (mutation && error.code()=="engine_transport_failed");
            Failure::new(if unknown {"outcome_unknown"}else{error.code()},if unknown {format!("{error}. The action may have happened; observe before deciding and never replay automatically.")}else{error.to_string()},if unknown{3}else{1})
        })
    }
    pub fn value(&self, request: EngineRequest, mutation: bool) -> Result<Value> {
        let response = serde_json::to_value(self.request(request, mutation)?)?;
        Ok(response.get("data").cloned().unwrap_or(Value::Null))
    }
}
impl Drop for Worker {
    fn drop(&mut self) {
        let _ = self.client.handle_controlled(
            EngineRequest::SessionDisconnected,
            TraceContext::root(),
            RequestControl::with_timeout_for_session(Duration::from_secs(2), self.session.clone()),
        );
    }
}
pub fn doctor(args: &Arguments) -> Result<(Value, u8)> {
    let app = app_path();
    let mut checks = serde_json::Map::new();
    let present = app.join("Contents/Info.plist").is_file();
    checks.insert("app".into(),json!({"status":if present{"ok"}else{"fail"},"summary":if present{"Worker bundle exists"}else{"Worker bundle missing"},"detail":{"path":app}}));
    let signature = command(
        "/usr/bin/codesign",
        &["--verify", "--deep", "--strict", app.to_str().unwrap_or("")],
    );
    let requirement = command(
        "/usr/bin/codesign",
        &["-d", "-r-", app.to_str().unwrap_or("")],
    );
    let signed = signature.is_ok()
        && requirement
            .as_ref()
            .is_ok_and(|value| !value.contains("cdhash"));
    checks.insert("signature".into(),json!({"status":if signed{"ok"}else{"fail"},"summary":if signed{"Certificate signature verified"}else{"Signature verification failed or ad-hoc"},"detail":requirement.unwrap_or_else(|error|error.message)}));
    let worker = match Worker::connect(args) {
        Ok(worker) => worker,
        Err(error) => {
            return Ok((
                json!({"status":"unreachable","exitCode":2,"checks":checks,"error":{"code":error.code,"message":error.message}}),
                2,
            ));
        }
    };
    let snapshot = worker.value(EngineRequest::Snapshot, false)?;
    let permissions = if args.flag("passive") {
        snapshot.get("permissions").cloned().unwrap_or(Value::Null)
    } else {
        worker.value(EngineRequest::Permissions, false)?
    };
    for (key, label) in [
        ("accessibility", "Accessibility"),
        ("screenRecording", "Screen Recording"),
    ] {
        let grant = permissions[key].as_bool() == Some(true);
        checks.insert(if key=="screenRecording"{"screen_recording"}else{key}.into(),json!({"status":if grant{"ok"}else{"fail"},"summary":format!("{label}: {}",if grant{"allowed"}else{"not allowed"}),"detail":{"passive":args.flag("passive"),"captureAttempted":false,"evidence":permissions.get("screenCapture")}}));
    }
    checks.insert("worker".into(),json!({"status":"ok","summary":"Rust engine reachable","detail":{"socket":socket_path(),"runtime":snapshot["runtime"],"phase":snapshot["phase"]}}));
    let browser_args = Arguments {
        command: "browsers".into(),
        positional: vec![],
        options: Default::default(),
    };
    checks.insert("browsers".into(),json!({"status":"info","summary":"Browser registration inventory","detail":crate::browser::run(&browser_args)?}));
    let degraded = checks
        .values()
        .any(|check| check["status"] == "fail" || check["status"] == "warn");
    let exit = if degraded { 1 } else { 0 };
    Ok((
        json!({"status":if degraded{"degraded"}else{"ok"},"exitCode":exit,"checks":checks}),
        exit,
    ))
}

pub fn atomic_file(path: &Path, bytes: &[u8], replace: bool) -> Result<()> {
    use std::io::Write;
    use std::os::unix::fs::OpenOptionsExt;
    let parent = path
        .parent()
        .ok_or_else(|| Failure::usage("Output has no parent"))?;
    let temporary = parent.join(format!(".mcu-{}.tmp", uuid::Uuid::new_v4()));
    let result = (|| {
        let mut file = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&temporary)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        if replace {
            fs::rename(&temporary, path)?;
        } else {
            fs::hard_link(&temporary, path)?;
            fs::remove_file(&temporary)?;
        }
        Ok(())
    })();
    let _ = fs::remove_file(temporary);
    result
}
