mod config;
mod daemon;
mod error;
mod ipc;
mod proxy;
mod runtime;
mod wire;

use std::{process::ExitCode, time::Duration};

use config::Config;
use ipc::rpc;
use mcu_protocol::TraceContext;
use mcu_telemetry::{Level, Telemetry, TelemetryConfig};
use wire::Packet;

#[tokio::main]
async fn main() -> ExitCode {
    let mode = if std::env::args().any(|argument| argument == "--daemon") {
        "daemon"
    } else if std::env::args().any(|argument| argument == "--status") {
        "status"
    } else if std::env::args().any(|argument| argument == "--stop") {
        "stop"
    } else {
        "proxy"
    };
    let config = match Config::load() {
        Ok(value) => value,
        Err(error) => {
            eprintln!("mcu-gateway: {error}");
            return ExitCode::from(78);
        }
    };
    if let Err(error) = config.prepare_private_directory() {
        eprintln!("mcu-gateway: {error}");
        return ExitCode::from(78);
    }
    let mut telemetry_config = match TelemetryConfig::new(match mode {
        "daemon" => "mcu-gateway-daemon",
        "proxy" => "mcu-gateway-proxy",
        _ => "mcu-gateway-control",
    }) {
        Ok(value) => value,
        Err(error) => {
            eprintln!("mcu-gateway: {error}");
            return ExitCode::from(70);
        }
    };
    if telemetry_config.file.is_none() && mode == "daemon" {
        telemetry_config.file = Some(config.directory.join(format!("{mode}-events.jsonl")));
    }
    let telemetry = match Telemetry::start(telemetry_config) {
        Ok(value) => value,
        Err(error) => {
            eprintln!("mcu-gateway: {error}");
            return ExitCode::from(70);
        }
    };
    let mut process = telemetry.process_guard();

    let result = match mode {
        "daemon" => daemon::run(config.clone(), telemetry.clone())
            .await
            .map(|_| None),
        "status" => rpc(
            &config,
            &Packet::Status {
                trace: TraceContext::root().with_benchmark_env(),
            },
            Duration::from_secs(2),
            None,
        )
        .await
        .map(Some),
        "stop" => rpc(
            &config,
            &Packet::Stop {
                trace: TraceContext::root().with_benchmark_env(),
            },
            Duration::from_secs(3),
            None,
        )
        .await
        .map(Some),
        _ => proxy::run(config.clone(), telemetry.clone())
            .await
            .map(|_| None),
    };

    let exit = match result {
        Ok(output) => {
            if let Some(output) = output {
                println!("{output}");
            }
            telemetry
                .event(Level::Info, "process_stop", None)
                .flag("clean", true)
                .emit();
            ExitCode::SUCCESS
        }
        Err(error) => {
            telemetry
                .event(Level::Error, "process_stop", None)
                .flag("clean", false)
                .emit();
            eprintln!("mcu-gateway: {error}");
            ExitCode::from(70)
        }
    };
    let _ = telemetry.shutdown(Duration::from_secs(1));
    if exit == ExitCode::SUCCESS {
        process.mark_clean();
    }
    exit
}
