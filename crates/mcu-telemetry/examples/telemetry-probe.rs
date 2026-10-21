//! Subprocess E2E fixture, built for the VM suite, never installed as a product executable.
use std::{
    io::{self, Write},
    path::PathBuf,
    time::{Duration, Instant},
};

use mcu_protocol::{Outcome, TraceContext};
use mcu_telemetry::{Level, SafeLabel, Telemetry, TelemetryConfig, diagnostic_manifest};
use serde_json::json;

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let mut args = std::env::args().skip(1);
    let mode = args.next().unwrap_or_else(|| "normal".into());
    if mode == "diagnostics" {
        let paths = args.map(PathBuf::from).collect::<Vec<_>>();
        println!("{}", serde_json::to_string(&diagnostic_manifest(&paths))?);
        return Ok(());
    }
    let mut config = TelemetryConfig::new("telemetry-e2e")?;
    config.queue_capacity = if mode == "burst" || mode == "panic" {
        1
    } else {
        16
    };
    config.max_file_bytes = 4096;
    config.retained_files = 2;
    let telemetry = Telemetry::start(config)?;
    let mut process = telemetry.process_guard();
    let trace = TraceContext::root().with_benchmark_env();
    if mode == "exit" {
        std::process::exit(23);
    }
    if mode == "error" {
        return Err("fixture error".into());
    }
    if mode == "hold" {
        telemetry
            .event(Level::Info, "holder_ready", Some(&trace))
            .emit();
        assert!(telemetry.flush(Duration::from_secs(2)));
        println!("{}", json!({"file": telemetry.file_path(), "ready": true}));
        io::stdout().flush()?;
        let mut line = String::new();
        io::stdin().read_line(&mut line)?;
    } else if mode == "burst" || mode == "panic" {
        let started = Instant::now();
        let mut samples = std::thread::scope(|scope| {
            let mut workers = Vec::new();
            for _ in 0..8 {
                let telemetry = telemetry.clone();
                let trace = trace.clone();
                workers.push(scope.spawn(move || {
                    let mut samples = Vec::new();
                    for index in 0..10_000 {
                        let emission = Instant::now();
                        telemetry
                            .event(Level::Debug, "burst", Some(&trace))
                            .count("index", index)
                            .emit();
                        samples.push(emission.elapsed().as_secs_f64() * 1_000_000.0);
                    }
                    samples
                }));
            }
            workers
                .into_iter()
                .flat_map(|worker| worker.join().expect("producer completed"))
                .collect::<Vec<_>>()
        });
        samples.sort_by(f64::total_cmp);
        if mode == "panic" {
            panic!(
                "{}",
                std::env::var("MCU_E2E_PRIVATE_PANIC").unwrap_or_default()
            );
        }
        let flushed = telemetry.flush(Duration::from_secs(5));
        println!(
            "{}",
            json!({"file": telemetry.file_path(), "stats": telemetry.stats(),
                "flushed": flushed, "producerMs": started.elapsed().as_secs_f64() * 1000.0,
                "emitP95Micros": samples[samples.len() * 95 / 100]})
        );
    } else {
        let span = telemetry.span(SafeLabel::from_static("probe"), trace.clone());
        span.finish(Outcome::Success, None);
        drop(telemetry.span(SafeLabel::from_static("abandoned"), trace.clone()));
        for index in 0..if mode == "rotate" { 64 } else { 1 } {
            telemetry
                .event(Level::Info, "probe", Some(&trace))
                .count("index", index)
                .emit();
            let _ = telemetry.flush(Duration::from_secs(2));
        }
        let flushed = telemetry.flush(Duration::from_secs(2));
        println!(
            "{}",
            json!({"file": telemetry.file_path(), "stats": telemetry.stats(), "flushed": flushed})
        );
    }
    process.mark_clean();
    Ok(())
}
