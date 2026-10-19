#[tokio::main]
async fn main() -> ExitCode {
    if std::env::var("MACOS_COMPUTER_USE_MIGRATION_PROBE").as_deref() != Ok("1") {
        eprintln!(
            "mcu-server is a migration probe, not the production server; set \
             MACOS_COMPUTER_USE_MIGRATION_PROBE=1 only in the Rust foundation E2E suite"
        );
        return ExitCode::from(78);
    }

    let telemetry = match TelemetryConfig::new("mcu-server").and_then(Telemetry::start) {
        Ok(value) => value,
        Err(error) => {
            eprintln!("mcu-server telemetry setup failed: {error}");
            return ExitCode::from(70);
        }
    };
    telemetry
        .event(Level::Info, "server_start", None)
        .label("mode", SafeLabel::from_static("migration_probe"))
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
                .unwrap_or_else(|| Duration::from_secs(35));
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
    let service = match (MigrationServer {
        telemetry: telemetry.clone(),
        engine,
        remote_engine,
    })
    .serve(stdio())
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
    match outcome {
        Ok(_) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("mcu-server transport failed: {error}");
            ExitCode::from(70)
        }
    }
}
