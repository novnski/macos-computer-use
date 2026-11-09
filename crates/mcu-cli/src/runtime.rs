use crate::{Failure, Result, arguments::Arguments};
use mcu_engine::{
    CaptureOptions, EngineRequest, EngineResponse, EngineService, EngineSocketClient,
    RequestControl, ScreenCapture,
};
use mcu_protocol::{Outcome, TraceContext};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    borrow::Cow,
    env, fs,
    path::{Path, PathBuf},
    process::Command,
    sync::OnceLock,
    time::Duration,
};

#[path = "worker_session.rs"]
mod worker_session;
use worker_session::SessionLease;

#[path = "doctor.rs"]
mod doctor_impl;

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
    owner: Value,
    launched: bool,
    activity_summary: Option<String>,
    capture_support: OnceLock<bool>,
}
impl Worker {
    /// App readiness for transport bootstrap only. Passive lifecycle controls use their
    /// existing stateless path; neither this helper nor those controls enroll a tool owner.
    pub fn ensure_ready(args: &Arguments) -> Result<()> {
        Self::prepare_owner(args).map(|_| ())
    }
    fn prepare_owner(args: &Arguments) -> Result<(Value, bool)> {
        let private = mcu_engine::private_engine_configuration()
            .map_err(|error| Failure::new(error.code(), error.to_string(), 1))?;
        let mut launched = false;
        if std::os::unix::net::UnixStream::connect(socket_path()).is_err() {
            if args.flag("no-launch") {
                return Err(Failure::new(
                    "worker_unreachable",
                    "Worker is not reachable; --no-launch prevented launch",
                    2,
                ));
            }
            launch(&app_path())?;
            launched = true;
        }
        let owner = crate::readiness::wait(
            &socket_path(),
            &bundle_build_id(&app_path())?,
            private.as_ref(),
            Duration::from_secs(15),
        )?;
        Ok((owner, launched))
    }
    pub fn connect(args: &Arguments) -> Result<Self> {
        let (owner, launched) = Self::prepare_owner(args)?;
        let client = EngineSocketClient::new(socket_path());
        let session = SessionLease::enroll(client.clone())?;
        Ok(Self {
            client,
            session,
            owner,
            launched,
            activity_summary: args.text("summary").map(str::to_owned),
            capture_support: OnceLock::new(),
        })
    }
    /// Only the two capture consumers opt this owned client into binary artifacts.
    pub fn request_capture(&self, options: CaptureOptions) -> Result<ScreenCapture> {
        if self.capture_support.get().is_none() {
            let health = self
                .client
                .with_request_timeout(Duration::from_secs(2))
                .handle_controlled(
                    EngineRequest::Health,
                    TraceContext::root().with_benchmark_env(),
                    RequestControl::with_timeout_for_session(
                        Duration::from_secs(2),
                        self.session.id().to_owned(),
                    ),
                )
                .map_err(|error| Failure::new(error.code(), error.to_string(), 1))?;
            let EngineResponse::Health(health) = health else {
                return Err(Failure::new(
                    "worker_protocol_error",
                    "Capture capability response did not contain health",
                    1,
                ));
            };
            let supported = health.capture_artifact_v1 && health.capture_artifact_discard_v1;
            if supported {
                self.client.enable_capture_artifact_output();
            }
            let _ = self.capture_support.set(supported);
        }
        match self.request(EngineRequest::Capture(options), false)? {
            EngineResponse::Capture(capture) => {
                if self.capture_support.get() == Some(&true) && capture.artifact.is_none() {
                    return Err(Failure::new(
                        "worker_protocol_error",
                        "Negotiated capture returned no artifact",
                        1,
                    ));
                }
                Ok(capture)
            }
            _ => Err(Failure::new(
                "worker_protocol_error",
                "Capture returned a mismatched response",
                1,
            )),
        }
    }
    /// Resolve only at the file/hash consumer. Legacy replies are borrowed unchanged.
    fn capture_png<'a>(&self, capture: &'a ScreenCapture) -> Result<Cow<'a, [u8]>> {
        match (&capture.artifact, capture.png.is_empty()) {
            (None, false) => Ok(Cow::Borrowed(&capture.png)),
            (Some(artifact), true) => {
                let mut metadata = serde_json::to_value(capture)?;
                let object = metadata.as_object_mut().expect("typed capture metadata");
                object.remove("png");
                object.remove("artifact");
                if artifact.metadata != metadata || artifact.mime_type != "image/png" {
                    return Err(Failure::new(
                        "worker_protocol_error",
                        "Capture artifact metadata does not match its result",
                        1,
                    ));
                }
                self.client
                    .read_capture_artifact(
                        artifact,
                        TraceContext::root().with_benchmark_env(),
                        RequestControl::with_timeout_for_session(
                            Duration::from_secs(15),
                            self.session.id().to_owned(),
                        ),
                    )
                    .map(Cow::Owned)
                    .map_err(|error| Failure::new(error.code(), error.to_string(), 1))
            }
            _ => Err(Failure::new(
                "worker_protocol_error",
                "Capture must contain exactly one image body",
                1,
            )),
        }
    }
    pub fn validate_capture(&self, capture: &ScreenCapture) -> Result<()> {
        if let Some(artifact) = &capture.artifact {
            self.client
                .validate_capture_artifact(
                    artifact,
                    TraceContext::root().with_benchmark_env(),
                    RequestControl::with_timeout_for_session(
                        Duration::from_secs(2),
                        self.session.id().to_owned(),
                    ),
                )
                .map_err(|error| Failure::new(error.code(), error.to_string(), 1))?;
        }
        Ok(())
    }
    fn discard_capture(&self, capture: &ScreenCapture) -> Result<()> {
        let Some(artifact) = &capture.artifact else {
            return Ok(());
        };
        let response = self
            .client
            .with_request_timeout(Duration::from_secs(2))
            .handle_controlled(
                EngineRequest::CaptureArtifact(mcu_engine::CaptureArtifactOperation::Discard {
                    artifact_id: artifact.artifact_id,
                    engine_instance_id: artifact.engine_instance_id.clone(),
                }),
                TraceContext::root().with_benchmark_env(),
                RequestControl::with_timeout_for_session(
                    Duration::from_secs(2),
                    self.session.id().to_owned(),
                ),
            )
            .map_err(|error| Failure::new(error.code(), error.to_string(), 1))?;
        match response {
            EngineResponse::CaptureArtifact(mcu_engine::CaptureArtifactResult::Discarded) => Ok(()),
            _ => Err(Failure::new(
                "worker_protocol_error",
                "Capture discard returned a mismatched response",
                1,
            )),
        }
    }
    pub fn consume_capture<T>(
        &self,
        capture: &ScreenCapture,
        consume: impl FnOnce(&[u8]) -> Result<T>,
    ) -> Result<T> {
        let result = self.capture_png(capture).and_then(|bytes| consume(&bytes));
        // Disposal is sent once and does not replace the file/hash result if its reply is lost.
        if let Err(error) = self.discard_capture(capture) {
            eprintln!(
                "mcu: capture cleanup acknowledgement unavailable ({}); do not replay the command",
                error.code
            );
        }
        result
    }
    pub fn request(&self, request: EngineRequest, mutation: bool) -> Result<EngineResponse> {
        let control = RequestControl::with_timeout_for_session(
            Duration::from_secs(120),
            self.session.id().to_owned(),
        );
        // Activity is caller-provided metadata only; retain the admitted session and deadline.
        let control = if mutation {
            control.with_activity(Some("mcu"), self.activity_summary.as_deref())
        } else {
            control
        };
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
    doctor_impl::run(args)
}
pub fn atomic_file(path: &Path, bytes: &[u8], replace: bool) -> Result<()> {
    atomic_file_checked(path, bytes, replace, || Ok(()))
}
pub fn atomic_file_checked(
    path: &Path,
    bytes: &[u8],
    replace: bool,
    validate: impl FnOnce() -> Result<()>,
) -> Result<()> {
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
        validate()?;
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
