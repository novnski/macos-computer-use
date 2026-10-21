use std::{process::ExitCode, time::Duration};

use mcu_telemetry::{Level, Telemetry, TelemetryConfig};

#[tokio::main]
async fn main() -> ExitCode {
    // Diagnostics are stable labels only. Do not print native packets, URLs, tokens or IO errors.
    let telemetry = match TelemetryConfig::new("browser_host").and_then(Telemetry::start) {
        Ok(telemetry) => telemetry,
        Err(_) => {
            eprintln!("browser_host_telemetry_unavailable");
            return ExitCode::FAILURE;
        }
    };
    let result = mcu_browser::host::run(telemetry.clone()).await;
    if result.is_err() {
        telemetry
            .event(Level::Error, "browser_host_failed", None)
            .emit();
    }
    telemetry.flush(Duration::from_secs(1));
    if result.is_ok() {
        ExitCode::SUCCESS
    } else {
        ExitCode::FAILURE
    }
}
