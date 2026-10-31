use crate::{Failure, Result, arguments::Arguments};
use mcu_engine::{
    EngineRequest, EngineResponse, EngineService, EngineSocketClient, RequestControl,
};
use mcu_protocol::{Outcome, TraceContext};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    env, fs,
    path::{Path, PathBuf},
    process::Command,
    time::Duration,
};

#[path = "worker_session.rs"]
mod worker_session;
use worker_session::SessionLease;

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
pub fn durable_executable(path: PathBuf) -> Result<PathBuf> {
    let text = path.to_string_lossy();
    if text.contains("/_npx/")
        || text.contains("/fnm_multishells/")
        || text.contains("/Caskroom/")
        || text.starts_with("/private/var/folders/")
        || text.starts_with("/var/folders/")
        || text.starts_with("/tmp/")
        || text.starts_with("/private/tmp/")
    {
        return Err(Failure::new(
            "runtime_ephemeral",
            "This runtime is in a temporary/cache directory. Run mcu install first, then use ~/.local/bin/mcu to configure clients or browsers.",
            1,
        ));
    }
    Ok(path)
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
pub fn bundle_build_id(app: &Path) -> Result<String> {
    use std::io::Read;
    let mut file = fs::File::open(app.join("Contents/MacOS/macos-computer-use-worker"))?;
    let mut hash = Sha256::new();
    let mut buffer = [0_u8; 65536];
    loop {
        let length = file.read(&mut buffer)?;
        if length == 0 {
            break;
        }
        hash.update(&buffer[..length]);
    }
    Ok(format!("{:x}", hash.finalize()))
}
pub fn launch(app: &Path) -> Result<()> {
    let private = mcu_engine::private_engine_configuration()
        .map_err(|error| Failure::new(error.code(), error.to_string(), 1))?;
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
    if private.is_some() {
        arguments.insert(1, "-n".into());
    }
    // LaunchServices does not inherit the calling shell's product overrides automatically.
    // Pass only this product's namespace, never arbitrary shell credentials or environment.
    for (key, value) in env::vars().filter(|(key, _)| {
        key.starts_with("MACOS_COMPUTER_USE_")
            && !(key == "MACOS_COMPUTER_USE_RUST_APP_PREVIEW"
                && private
                    .as_ref()
                    .is_some_and(|config| config.mode == mcu_engine::PrivateEngineMode::EngineHost))
    }) {
        arguments.extend(["--env".into(), format!("{key}={value}")]);
    }
    if private
        .as_ref()
        .is_some_and(|config| config.mode == mcu_engine::PrivateEngineMode::EngineHost)
    {
        arguments.extend([
            "--env".into(),
            "MACOS_COMPUTER_USE_RUST_APP_PREVIEW=1".into(),
            "--args".into(),
            "--engine-host".into(),
        ]);
    }
    let borrowed: Vec<_> = arguments.iter().map(String::as_str).collect();
    command("/usr/bin/open", &borrowed)?;
    crate::readiness::wait(
        &socket_path(),
        &bundle_build_id(app)?,
        private.as_ref(),
        Duration::from_secs(15),
    )?;
    Ok(())
}

pub struct Worker {
    client: EngineSocketClient,
    session: SessionLease,
}
impl Worker {
    /// App readiness for transport bootstrap only. Passive lifecycle controls use their
    /// existing stateless path; neither this helper nor those controls enroll a tool owner.
    pub fn ensure_ready(args: &Arguments) -> Result<()> {
        let private = mcu_engine::private_engine_configuration()
            .map_err(|error| Failure::new(error.code(), error.to_string(), 1))?;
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
        crate::readiness::wait(
            &socket_path(),
            &bundle_build_id(&app_path())?,
            private.as_ref(),
            Duration::from_secs(15),
        )?;
        Ok(())
    }
    pub fn connect(args: &Arguments) -> Result<Self> {
        Self::ensure_ready(args)?;
        let client = EngineSocketClient::new(socket_path());
        let session = SessionLease::enroll(client.clone())?;
        Ok(Self { client, session })
    }
    pub fn request(&self, request: EngineRequest, mutation: bool) -> Result<EngineResponse> {
        let control = RequestControl::with_timeout_for_session(
            Duration::from_secs(120),
            self.session.id().to_owned(),
        );
        self.client.handle_controlled(request,TraceContext::root().with_benchmark_env(),control).map_err(|error| {
            let unknown=error.outcome()==Outcome::Unknown || (mutation && error.code()=="engine_transport_failed");
            let mut failure = Failure::new(if unknown {"outcome_unknown"}else{error.code()},if unknown {format!("{error}. The action may have happened; observe before deciding and never replay automatically.")}else{error.to_string()},if unknown{3}else{1});
            failure.details = error.details().cloned().map(Box::new);
            failure
        })
    }
    pub fn value(&self, request: EngineRequest, mutation: bool) -> Result<Value> {
        let response = serde_json::to_value(self.request(request, mutation)?)?;
        Ok(response.get("data").cloned().unwrap_or(Value::Null))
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
    checks.insert("signature".into(),json!({"status":if signed{"ok"}else{"fail"},"summary":if signed{"Certificate signature verified"}else{"Signature verification failed or ad-hoc"},"detail":{"requirement":requirement.unwrap_or_else(|error|error.message)}}));
    let worker = match Worker::connect(args) {
        Ok(worker) => worker,
        Err(error) => {
            return Ok((
                {
                    checks.insert("worker".into(),json!({"status":"fail","summary":error.message,"detail":{"code":error.code}}));
                    doctor_report(checks, "unreachable", 2)
                },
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
    if !args.flag("passive") && permissions["accessibility"] == true {
        let probe = worker.request(
            EngineRequest::Observe(
                mcu_engine::ObserveOptions::bounded(
                    mcu_engine::AppTarget::Query {
                        query: "com.apple.dock".into(),
                    },
                    100,
                    8,
                )
                .passive_only(),
            ),
            false,
        );
        checks.insert("accessibility".into(),match probe{
            Ok(EngineResponse::Observe(observation))=>json!({"status":if observation.elements.is_empty(){"warn"}else{"ok"},"summary":"Live Dock accessibility read completed","detail":{"trusted":true,"dockItems":observation.elements.len()}}),
            Err(error)if error.code=="application_not_found"=>json!({"status":"ok","summary":"Accessibility allowed; Dock is not running, so its read was skipped","detail":{"trusted":true,"dockItems":0}}),
            Err(error)=>json!({"status":"fail","summary":"Accessibility trust is present but a real AX read failed","detail":{"trusted":true,"code":error.code}}),
            _=>json!({"status":"fail","summary":"Unexpected accessibility probe reply"}),
        });
    }
    if permissions["screenRecording"] == true {
        if args.flag("passive") {
            let usable = permissions["screenCapture"]["lastCapture"] == "succeeded";
            checks.insert("screen_recording".into(),json!({"status":if usable{"ok"}else{"warn"},"summary":if usable{"Allowed; last capture succeeded; live capture skipped"}else{"Allowed in Settings; no successful capture recorded; live capture skipped"},"detail":{"stored":true,"captureAttempted":false,"screenCapture":permissions["screenCapture"]}}));
        } else {
            let probe = serde_json::from_value::<EngineRequest>(json!({"method":"capture_probe"}))
                .map_err(|_| {
                    Failure::new(
                        "capture_probe_unavailable",
                        "Worker has no tiny diagnostic capture probe",
                        1,
                    )
                })
                .and_then(|request| worker.value(request, false));
            checks.insert("screen_recording".into(),match probe{
                Ok(probe)=>json!({"status":if probe["usable"]==true{"ok"}else{"fail"},"summary":if probe["usable"]==true{"Allowed; a 2x2-pixel ScreenCaptureKit probe succeeded"}else{"Allowed in Settings, but the guarded capture probe did not succeed; inspect confirmation evidence"},"detail":{"stored":true,"captureAttempted":probe["captureAttempted"],"screenCapture":probe["confirmation"],"outcome":probe["outcome"]}}),
                Err(error)=>json!({"status":"fail","summary":"Capture probe unavailable or failed","detail":{"stored":true,"captureAttempted":if error.code=="capture_probe_unavailable"{json!(false)}else{Value::Null},"code":error.code}}),
            });
        }
    }
    checks.insert("worker".into(),json!({"status":"ok","summary":"Rust engine reachable","detail":{"socket":socket_path(),"runtime":snapshot["runtime"],"phase":snapshot["phase"]}}));
    let browser_args = Arguments {
        command: "browsers".into(),
        positional: vec![],
        options: Default::default(),
    };
    checks.insert("browsers".into(),json!({"status":"info","summary":"Browser registration inventory","detail":crate::browser::run(&browser_args)?}));
    let clients: Vec<_> = [
        "claude",
        "claude-desktop",
        "codex",
        "cursor",
        "gemini",
        "opencode",
        "vscode",
    ]
    .into_iter()
    .filter_map(|client| {
        crate::config::client_path(client)
            .ok()
            .map(|path| json!({"client":client,"present":path.is_file(),"path":path}))
    })
    .collect();
    checks.insert("clients".into(),json!({"status":"info","summary":"MCP client configuration inventory","detail":{"clients":clients}}));
    let skills: Vec<_> = [
        (
            "claude",
            env::var_os("CLAUDE_CONFIG_DIR")
                .map(PathBuf::from)
                .unwrap_or_else(|| home().join(".claude")),
        ),
        (
            "codex",
            env::var_os("CODEX_HOME")
                .map(PathBuf::from)
                .unwrap_or_else(|| home().join(".codex")),
        ),
    ]
    .into_iter()
    .map(|(target, path)| {
        let path = path.join("skills/macos-computer-use/SKILL.md");
        json!({"target":target,"present":path.is_file(),"path":path})
    })
    .collect();
    checks.insert(
        "skill".into(),
        json!({"status":"info","summary":"Agent skill inventory","detail":{"targets":skills}}),
    );
    let gateway = env::var_os("MACOS_COMPUTER_USE_GATEWAY_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| home().join("Library/Caches/macos-computer-use/gateway-rust"));
    let socket = gateway.join("ipc.sock");
    let gateway_status = if socket.exists() {
        sibling("mcu").and_then(|path|command(path.to_str().unwrap_or(""),&["gateway","--status"])).map(|output|json!({"status":"ok","summary":"Gateway is reachable","detail":{"status":serde_json::from_str::<Value>(&output).ok()}})).unwrap_or_else(|error|json!({"status":"warn","summary":"Gateway status read failed","detail":{"code":error.code}}))
    } else {
        json!({"status":"info","summary":"Gateway is not running","detail":{"directory":gateway}})
    };
    checks.insert("gateway".into(), gateway_status);
    let degraded = checks
        .values()
        .any(|check| check["status"] == "fail" || check["status"] == "warn");
    let exit = if degraded { 1 } else { 0 };
    Ok((
        doctor_report(checks, if degraded { "degraded" } else { "ok" }, exit),
        exit,
    ))
}
fn doctor_report(checks: serde_json::Map<String, Value>, status: &str, exit: u8) -> Value {
    let checks: Vec<_> = checks
        .into_iter()
        .map(|(id, mut check)| {
            check["id"] = json!(id);
            check["title"] = json!(id.replace('_', " "));
            check
        })
        .collect();
    let checked = command("/bin/date", &["-u", "+%Y-%m-%dT%H:%M:%SZ"]).unwrap_or_default();
    json!({"status":status,"exitCode":exit,"checkedAt":checked.trim(),"version":env!("CARGO_PKG_VERSION"),"checks":checks})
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
