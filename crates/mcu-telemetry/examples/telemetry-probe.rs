//! Subprocess E2E fixture, built for the VM suite, never installed as a product executable.
use std::{
    io::{self, Write},
    path::PathBuf,
    sync::atomic::{AtomicBool, AtomicU64, Ordering},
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
    if matches!(
        mode.as_str(),
        "shutdown-race"
            | "shutdown-pending"
            | "owner-lifetime"
            | "terminal-backpressure"
            | "panic-backpressure"
    ) {
        config.queue_capacity = 1024;
        config.max_file_bytes = 1024 * 1024;
    }
    if matches!(
        mode.as_str(),
        "shutdown-pending" | "terminal-backpressure" | "panic-backpressure"
    ) {
        config.stderr = true;
    }
    if mode == "owner-lifetime" {
        // The VM parent deliberately leaves stderr unread, blocking this detached writer. No
        // process guard/hook retains its lease: only the writer itself may keep ownership alive.
        config.stderr = true;
        let telemetry = Telemetry::start(config.clone())?;
        for _ in 0..100_000 {
            telemetry
                .event(Level::Info, "ownership_backpressure", None)
                .emit();
        }
        assert!(!telemetry.flush(Duration::from_millis(250)));
        drop(telemetry);
        config.stderr = false;
        let replacement = Telemetry::start(config)?;
        println!(
            "{}",
            json!({"file": replacement.file_path(), "ready": true})
        );
        io::stdout().flush()?;
        let mut line = String::new();
        io::stdin().read_line(&mut line)?;
        assert!(replacement.shutdown(Duration::from_secs(2)));
        return Ok(());
    }
    let telemetry = Telemetry::start(config)?;
    let mut process = telemetry.process_guard();
    let trace = TraceContext::root().with_benchmark_env();
    if matches!(
        mode.as_str(),
        "terminal-backpressure" | "panic-backpressure"
    ) {
        for _ in 0..100_000 {
            telemetry
                .event(Level::Info, "terminal_backpressure", None)
                .emit();
        }
        assert!(!telemetry.flush(Duration::from_millis(250)));
        println!("{}", json!({"file": telemetry.file_path(), "ready": true}));
        io::stdout().flush()?;
        if mode == "panic-backpressure" {
            panic!(
                "{}",
                std::env::var("MCU_E2E_PRIVATE_PANIC").unwrap_or_default()
            );
        }
        process.mark_clean();
        return Ok(());
    }
    if mode == "exit" {
        std::process::exit(23);
    }
    if mode == "error" {
        return Err("fixture error".into());
    }
    if mode == "shutdown-pending" {
        // Fewer messages than the queue capacity: Shutdown fits while stderr's unread pipe
        // blocks the writer. The parent resumes stderr only after our second batch is emitted.
        for _ in 0..512 {
            telemetry.event(Level::Info, "before_shutdown", None).emit();
        }
        if telemetry.shutdown(Duration::from_millis(250)) {
            return Err("expected VM parent's stderr backpressure".into());
        }
        for _ in 0..128 {
            telemetry.event(Level::Info, "after_shutdown", None).emit();
        }
        println!("{}", json!({"file": telemetry.file_path(), "ready": true}));
        io::stdout().flush()?;
        let mut line = String::new();
        io::stdin().read_line(&mut line)?;
        // After the parent resumes stderr, this observes the writer's disconnect. It cannot
        // succeed because the earlier Shutdown is already ahead of this control message.
        if telemetry.flush(Duration::from_secs(2)) {
            return Err("flush unexpectedly passed a queued shutdown".into());
        }
        println!(
            "{}",
            json!({"stats": telemetry.stats(), "emittedEvents": 641})
        );
    } else if mode == "shutdown-race" {
        let stopped = AtomicBool::new(false);
        let emitted = AtomicU64::new(1); // process_start
        let flushed = std::thread::scope(|scope| {
            for _ in 0..8 {
                let telemetry = &telemetry;
                let trace = &trace;
                let stopped = &stopped;
                let emitted = &emitted;
                scope.spawn(move || {
                    while !stopped.load(Ordering::Relaxed) {
                        telemetry
                            .event(Level::Info, "shutdown_race", Some(trace))
                            .emit();
                        emitted.fetch_add(1, Ordering::Relaxed);
                    }
                });
            }
            while emitted.load(Ordering::Relaxed) < 1024 {
                std::thread::yield_now();
            }
            let flushed = telemetry.shutdown(Duration::from_secs(5));
            stopped.store(true, Ordering::Relaxed);
            flushed
        });
        println!(
            "{}",
            json!({"file": telemetry.file_path(), "stats": telemetry.stats(),
            "flushed": flushed, "emittedEvents": emitted.load(Ordering::Relaxed)})
        );
    } else if mode == "hold" {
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
