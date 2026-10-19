use std::{process::ExitCode, time::Duration};

use mcu_protocol::{Outcome, TraceContext};
use mcu_telemetry::{Level, SafeLabel, Telemetry, TelemetryConfig};
use rmcp::{
    ServiceExt, handler::server::wrapper::Parameters, schemars, tool, tool_router, transport::stdio,
};
use serde::{Deserialize, Serialize};

#[derive(Clone)]
struct MigrationServer {
    telemetry: Telemetry,
}

#[derive(Debug, Deserialize, schemars::JsonSchema)]
struct MigrationStatusParams {}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct MigrationStatus {
    runtime: &'static str,
    phase: &'static str,
    production_ready: bool,
    legacy_fallbacks: u8,
    telemetry_schema: u8,
}

#[tool_router(server_handler)]
impl MigrationServer {
    /// Foundation-only MCP conformance probe. This tool is not part of the production catalog.
    #[tool(
        name = "mcu_migration_status",
        description = "Report the Rust migration probe state. Available only in explicit migration-probe mode."
    )]
    fn migration_status(
        &self,
        Parameters(MigrationStatusParams {}): Parameters<MigrationStatusParams>,
    ) -> String {
        let trace = TraceContext::root().with_benchmark_env();
        let span = self
            .telemetry
            .span(SafeLabel::from_static("mcp.migration_status"), trace);
        let result = MigrationStatus {
            runtime: "rust",
            phase: "foundation",
            production_ready: false,
            legacy_fallbacks: 0,
            telemetry_schema: 1,
        };
        span.finish(Outcome::Success, None);
        serde_json::to_string(&result).expect("migration status is serializable")
    }
}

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

    let service = match (MigrationServer {
        telemetry: telemetry.clone(),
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
