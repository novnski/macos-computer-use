use std::{process::ExitCode, time::Duration};

use mcu_telemetry::{Level, Telemetry, TelemetryConfig};

#[tokio::main]
async fn main() -> ExitCode {
    let args: Vec<_> = std::env::args_os().skip(1).collect();
    if args
        .first()
        .is_some_and(|arg| arg == "--recover-session-resource")
    {
        if args.len() != 1 {
            return ExitCode::FAILURE;
        }
        return if mcu_browser::recovery::run().await.is_ok() {
            ExitCode::SUCCESS
        } else {
            ExitCode::FAILURE
        };
    }
    // Chrome supplies the extension origin and may supply a parent window argument.
    // Diagnostics are stable labels only. Do not print native packets, URLs, tokens or IO errors.
    let telemetry = match TelemetryConfig::new("browser_host").and_then(Telemetry::start) {
        Ok(telemetry) => telemetry,
        Err(_) => {
            eprintln!("browser_host_telemetry_unavailable");
            return ExitCode::FAILURE;
        }
    };
    let mut process = telemetry.process_guard();
    let result = mcu_browser::host::run(telemetry.clone()).await;
    if result.is_err() {
        telemetry
            .event(Level::Error, "browser_host_failed", None)
            .emit();
    }
    let exit = if result.is_ok() {
        ExitCode::SUCCESS
    } else {
        ExitCode::FAILURE
    };
    let _ = telemetry.shutdown(Duration::from_secs(1));
    if exit == ExitCode::SUCCESS {
        process.mark_clean();
    }
    exit
}
