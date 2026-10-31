#[tokio::main]
async fn main() -> ExitCode {
    // The independent substitution owner is the same signed executable. It must start
    // before MCP mode validation, telemetry or engine socket setup: the typing worker
    // gives it only a private stdin/stdout pipe and a bounded JSON request.
    let arguments: Vec<_> = std::env::args_os().skip(1).collect();
    if arguments.len() == 1 && arguments[0] == std::ffi::OsStr::new("--pasteboard-lease-child") {
        return ExitCode::from(u8::try_from(mcu_engine::clipboard_lease_child()).unwrap_or(70));
    }
    if arguments.len() == 1 && arguments[0] == std::ffi::OsStr::new("--substitution-guard") {
        let code = mcu_engine::substitutions::run_guard_stdio();
        return ExitCode::from(u8::try_from(code).unwrap_or(70));
    }

    let migration_probe = std::env::var("MACOS_COMPUTER_USE_MIGRATION_PROBE").as_deref() == Ok("1");
    let connected =
        std::env::var("MACOS_COMPUTER_USE_RUST_CONNECTED_SERVER").as_deref() == Ok("1");
    let mode = match (migration_probe, connected) {
        (true, false) => "migration_probe",
        (false, true) => "connected",
        (false, false) => {
            eprintln!(
                "mcu-server requires explicit connected mode and an app-owned engine socket; \
                 embedded engine is available only with MACOS_COMPUTER_USE_MIGRATION_PROBE=1"
            );
            return ExitCode::from(78);
        }
        (true, true) => {
            eprintln!("mcu-server modes are mutually exclusive; choose connected or migration probe");
            return ExitCode::from(78);
        }
    };
    if connected && std::env::var_os("MACOS_COMPUTER_USE_ENGINE_SOCKET").is_none() {
        eprintln!("connected mcu-server requires MACOS_COMPUTER_USE_ENGINE_SOCKET");
        return ExitCode::from(78);
    }
    let catalog = match production_catalog::Catalog::from_env() {
        Ok(value) => Arc::new(value),
        Err(error) => { eprintln!("mcu-server catalog configuration: {error}"); return ExitCode::from(78); }
    };
    let result_shape = match production_shape::ResultShape::from_env() {
        Ok(value) => Arc::new(value),
        Err(error) => { eprintln!("mcu-server result configuration: {error}"); return ExitCode::from(78); }
    };
    // Recover abandoned journals at the next normal launch even if no new typed-text
    // request arrives. The owner detects live guards and preserves their journals.
    let _recovered = mcu_engine::substitutions::recover_abandoned();

    let telemetry = match TelemetryConfig::new("mcu-server").and_then(Telemetry::start) {
        Ok(value) => value,
        Err(error) => {
            eprintln!("mcu-server telemetry setup failed: {error}");
            return ExitCode::from(70);
        }
    };
    let mut process = telemetry.process_guard();
    telemetry
        .event(Level::Info, "server_start", None)
        .label("mode", SafeLabel::from_static(mode))
        .emit();

    let observation_ttl = std::env::var("MACOS_COMPUTER_USE_MIGRATION_OBSERVATION_TTL_MS")
        .ok()
        .and_then(|value| value.parse::<u64>().ok())
        .map(|value| Duration::from_millis(value.clamp(50, 60_000)))
        .unwrap_or_else(|| Duration::from_secs(60));
    let (engine, remote_engine): (Arc<dyn EngineService>, Option<EngineSocketClient>) = match std::env::var_os("MACOS_COMPUTER_USE_ENGINE_SOCKET") {
        Some(path) => {
            let request_timeout = std::env::var("MACOS_COMPUTER_USE_ENGINE_REQUEST_TIMEOUT_MS")
                .ok()
                .and_then(|value| value.parse::<u64>().ok())
                .map(|value| Duration::from_millis(value.clamp(50, 120_000)))
                .unwrap_or_else(|| Duration::from_secs(65));
            let remote = EngineSocketClient::with_limits(
                PathBuf::from(path),
                request_timeout,
                DEFAULT_ENGINE_FRAME_BYTES,
            );
            (Arc::new(remote.clone()), Some(remote))
        }
        None => (
            Arc::new(LocalEngine::with_observation_ttl(
                telemetry.clone(),
                observation_ttl,
            )),
            None,
        ),
    };
    if connected
        && let Err(error) = engine.snapshot(TraceContext::root().with_benchmark_env())
    {
        eprintln!("connected mcu-server could not reach app-owned engine: {error}");
        let _ = telemetry.shutdown(Duration::from_secs(1));
        return ExitCode::from(78);
    }
    let lifetime = CancellationToken::new();
    let session_id = std::env::var("MACOS_COMPUTER_USE_ENGINE_SESSION_ID")
        .ok()
        .filter(|value| {
            !value.is_empty()
                && value.len() <= 128
                && value.bytes().all(|byte| {
                    byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'-' | b'_' | b':')
                })
        })
        .unwrap_or_else(|| Uuid::new_v4().to_string());
    let disconnect_engine = engine.clone();
    let disconnect_session = session_id.clone();
    let disconnect_lifetime = lifetime.clone();
    tokio::spawn(async move {
        disconnect_lifetime.cancelled().await;
        let _ = tokio::task::spawn_blocking(move || disconnect_engine.handle_controlled(
            EngineRequest::SessionDisconnected, TraceContext::root(), RequestControl::for_session(disconnect_session),
        )).await;
    });
    let shutdown_engine = engine.clone();
    let shutdown_session = session_id.clone();
    let stdin = LifetimeStdin {
        inner: tokio::io::stdin(),
        lifetime: lifetime.clone(),
    };
    let native_bridge = js_native::NativeJsBridge {
        caller: engine_call::EngineCaller {
            engine: engine.clone(),
            remote_engine: remote_engine.clone(),
            lifetime: lifetime.clone(),
            session_id: session_id.clone(),
            telemetry: telemetry.clone(),
        },
        runtime: tokio::runtime::Handle::current(),
        observations: std::sync::Mutex::new(std::collections::VecDeque::new()),
        images: std::sync::Mutex::new(Vec::new()),
        production_compatibility: !migration_probe,
        browser: mcu_browser::BrowserSession::new(session_id.clone(), std::env::var_os("MACOS_COMPUTER_USE_ENGINE_SOCKET").map(PathBuf::from).as_deref()),
    };
    let service = match (MigrationServer {
        telemetry: telemetry.clone(),
        engine,
        remote_engine,
        javascript: JsSession::new(Arc::new(native_bridge), lifetime.clone()),
        migration_probe,
        catalog,
        result_shape,
        lifetime,
        session_id,
    })
    .serve((stdin, tokio::io::stdout()))
    .await
    {
        Ok(value) => value,
        Err(error) => {
            telemetry
                .event(Level::Error, "server_start_failed", None)
                .label("errorCode", SafeLabel::from_static("mcp_serve_failed"))
                .emit();
            let _ = telemetry.flush(Duration::from_secs(1));
            eprintln!("mcu-server failed to serve stdio: {error}");
            return ExitCode::from(70);
        }
    };

    let outcome = service.waiting().await;
    let _ = tokio::task::spawn_blocking(move || shutdown_engine.handle_controlled(
        EngineRequest::SessionDisconnected, TraceContext::root(), RequestControl::for_session(shutdown_session),
    )).await;
    telemetry
        .event(
            if outcome.is_ok() {
                Level::Info
            } else {
                Level::Error
            },
            "server_stop",
            None,
        )
        .flag("clean", outcome.is_ok())
        .emit();
    let _ = telemetry.shutdown(Duration::from_secs(1));
    if outcome.is_ok() {
        process.mark_clean();
    }
    match outcome {
        Ok(_) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("mcu-server transport failed: {error}");
            ExitCode::from(70)
        }
    }
}

struct LifetimeStdin {
    inner: tokio::io::Stdin,
    lifetime: CancellationToken,
}

impl tokio::io::AsyncRead for LifetimeStdin {
    fn poll_read(
        self: std::pin::Pin<&mut Self>,
        context: &mut std::task::Context<'_>,
        buffer: &mut tokio::io::ReadBuf<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        let this = self.get_mut();
        let before = buffer.filled().len();
        let had_capacity = buffer.remaining() > 0;
        let result = tokio::io::AsyncRead::poll_read(
            std::pin::Pin::new(&mut this.inner),
            context,
            buffer,
        );
        if matches!(result, std::task::Poll::Ready(Ok(())))
            && had_capacity
            && buffer.filled().len() == before
        {
            // Stdio EOF is the connection lifetime boundary. Cancel before rmcp drains active
            // handlers so CPU-bound JavaScript and native calls settle instead of being detached.
            this.lifetime.cancel();
        }
        result
    }
}
