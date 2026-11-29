//! Writer modes of the offline probe on disposable logs: a clean run, restart after a crash,
//! unread stderr, rotation, a burst over a one-slot queue, shutdown races, and the three ways a
//! process can end badly.
use super::{
    LONG, Probe, SENTINEL, SHORT, backpressure, flushed, private_file,
    process::{reject, succeed},
    trace::{count, events, terminal, terminal_path, text},
};
use anyhow::{Context, Result, ensure};
use serde_json::{Map, Value, json};
use std::{fs, os::unix::fs::PermissionsExt, path::PathBuf};

pub(super) struct Written {
    pub normal_file: PathBuf,
    pub panic_file: PathBuf,
    pub crash_recovery: Value,
    pub terminal_backpressure: Vec<Value>,
    pub burst: Map<String, Value>,
    pub emit_p95_micros: f64,
    pub shutdown_races: Vec<Value>,
}

pub(super) fn check(probe: &Probe) -> Result<Written> {
    let directory = probe.directory.clone();
    let at = |name: &str| directory.join(name);
    let normal_file = at("normal.jsonl");
    flushed(&probe.finish("normal", &normal_file)?, "normal")?;
    let normal_events = events(&normal_file)?;
    ensure!(
        normal_events
            .iter()
            .any(|event| event.fields.outcome.as_deref() == Some("abandoned")),
        "no abandoned span was recorded"
    );
    ensure!(
        normal_events.iter().all(|event| {
            event.schema_version == Some(2)
                && event
                    .process_instance_id
                    .as_deref()
                    .is_some_and(|id| !id.is_empty())
                && event.run_id.as_deref() == Some("rust-telemetry-e2e")
                && event.task_id.as_deref() == Some("failure-contract")
        }),
        "a record lacks the schema version, process instance or labels"
    );
    let normal_terminal = terminal(&normal_file)?;
    ensure!(
        normal_terminal.len() == 1 && normal_terminal[0].reason.as_deref() == Some("clean"),
        "normal exit did not leave one clean terminal record"
    );

    // Restart must preserve complete records and discard a crash's unterminated suffix, including
    // in the separately preopened terminal log. A large suffix must fail without an unbounded read.
    let recovery_file = at("recovery.jsonl");
    let completed = "{\"schemaVersion\":2,\"event\":\"before_crash\"}\n";
    let fragment = format!("{{\"schemaVersion\":2,\"event\":\"{SENTINEL}");
    let crashed = [recovery_file.clone(), terminal_path(&recovery_file)];
    for file in &crashed {
        private_file(file, format!("{completed}{fragment}").as_bytes())?;
    }
    flushed(&probe.finish("normal", &recovery_file)?, "recovery")?;
    let recovered_events = events(&recovery_file)?;
    let recovered_terminal = terminal(&recovery_file)?;
    ensure!(
        recovered_events
            .first()
            .is_some_and(|event| event.is("before_crash"))
            && recovered_events
                .iter()
                .any(|event| event.is("process_start")),
        "recovery lost the complete record or did not start"
    );
    ensure!(
        recovered_terminal.len() == 2
            && recovered_terminal[0].is("before_crash")
            && recovered_terminal[1].reason.as_deref() == Some("clean"),
        "recovered terminal log is not the complete record plus a clean exit"
    );
    for file in &crashed {
        ensure!(
            !text(file)?.contains(SENTINEL),
            "{} kept the crash fragment",
            file.display()
        );
    }
    let uncommitted_file = at("uncommitted.jsonl");
    private_file(&uncommitted_file, fragment.as_bytes())?;
    probe.finish("normal", &uncommitted_file)?;
    ensure!(
        events(&uncommitted_file)?
            .first()
            .is_some_and(|event| event.is("process_start")),
        "an uncommitted fragment survived a restart"
    );
    let long_suffix_file = at("long-suffix.jsonl");
    let long_suffix = vec![b'x'; 16 * 1024 + 1];
    private_file(&long_suffix_file, &long_suffix)?;
    probe.refuses(&long_suffix_file, "a 16 KiB unterminated suffix")?;
    ensure!(
        fs::read(&long_suffix_file)? == long_suffix,
        "the refused long suffix was modified"
    );

    // Leave stderr unread for the entire lifetime. Even after shutdown times out, terminal output
    // must not wait on the writer's stderr lock.
    let terminal_backpressure =
        backpressure::terminal_records(&directory, &|file| probe.command(file), SENTINEL)?;

    let rotated_file = at("rotate.jsonl");
    flushed(&probe.finish("rotate", &rotated_file)?, "rotate")?;
    let generation = |suffix: &str| at(&format!("rotate.jsonl{suffix}"));
    ensure!(
        fs::metadata(generation(".2"))?.len() > 0,
        "the second retained generation is empty"
    );
    ensure!(
        !generation(".3").try_exists()?,
        "a third generation was retained"
    );
    for suffix in ["", ".1", ".2"] {
        let file = generation(suffix);
        let metadata = fs::metadata(&file)?;
        ensure!(
            metadata.len() <= 4096 && metadata.permissions().mode() & 0o777 == 0o600,
            "{} is {} bytes with mode {:o}",
            file.display(),
            metadata.len(),
            metadata.permissions().mode() & 0o777
        );
        events(&file)?; // Every retained record is complete JSON.
    }

    let burst_file = at("burst.jsonl");
    let burst = probe.finish("burst", &burst_file)?;
    flushed(&burst, "burst")?;
    let dropped = count(&burst.stats, "droppedEvents")?;
    ensure!(dropped > 0, "the burst dropped nothing");
    ensure!(
        count(&burst.stats, "queueHighWater")? <= count(&burst.stats, "queueCapacity")?,
        "the queue exceeded its capacity"
    );
    let p95 = burst
        .emit_p95_micros
        .context("burst reported no emit p95")?;
    ensure!(p95 < 250.0, "emit p95 {p95} us exceeded 250 us");
    ensure!(
        dropped + count(&burst.stats, "writtenEvents")? == 80_001,
        "burst events are not all written or counted as dropped"
    );
    let burst_terminal = terminal(&burst_file)?;
    let last = burst_terminal
        .first()
        .context("burst left no terminal record")?;
    ensure!(
        last.stats.get("droppedEvents") == burst.stats.get("droppedEvents")
            && last.stats.get("pendingDrops") == burst.stats.get("pendingDrops"),
        "the terminal record's drop counts differ from the writer's"
    );

    // Shutdown must close producer admission before its queue marker. Otherwise producers can
    // enqueue behind that marker and their accepted events disappear when the receiver exits.
    let mut shutdown_races = Vec::new();
    for index in 0..8 {
        let race = probe.finish(
            "shutdown-race",
            &at(&format!("shutdown-race-{index}.jsonl")),
        )?;
        flushed(&race, "shutdown race")?;
        let emitted = race
            .emitted_events
            .context("shutdown race reported no count")?;
        ensure!(
            count(&race.stats, "droppedEvents")? + count(&race.stats, "writtenEvents")? == emitted,
            "every concurrently emitted event is written or counted as dropped"
        );
        shutdown_races
            .push(json!({"stats": race.stats, "emittedEvents": emitted, "flushed": true}));
    }

    let panic_file = at("panic.jsonl");
    reject(
        probe.command(&panic_file).arg("panic"),
        LONG,
        "a panicking probe",
    )?;
    let panic_terminal = terminal(&panic_file)?;
    ensure!(
        panic_terminal.len() == 1
            && panic_terminal[0].is("process_panic")
            && count(&panic_terminal[0].stats, "droppedEvents")? > 0,
        "the panic did not leave one terminal record with its drops"
    );
    ensure!(
        !text(&terminal_path(&panic_file))?.contains(SENTINEL),
        "the panic text reached the terminal log"
    );

    for (mode, reason) in [("exit", "unknown"), ("error", "error")] {
        let file = at(&format!("{mode}.jsonl"));
        reject(probe.command(&file).arg(mode), SHORT, mode)?;
        let records = terminal(&file)?;
        ensure!(
            records.len() == 1
                && records[0].is("process_exit")
                && records[0].reason.as_deref() == Some(reason),
            "{mode} did not leave one process_exit record with reason {reason}"
        );
    }
    let invalid_label_file = at("invalid-label.jsonl");
    succeed(
        probe
            .command(&invalid_label_file)
            .arg("normal")
            .env("MACOS_COMPUTER_USE_RUN_ID", SENTINEL),
        Some(LONG),
    )?;
    ensure!(
        events(&invalid_label_file)?
            .iter()
            .all(|event| event.run_id.is_none()),
        "an invalid run label was recorded"
    );
    Ok(Written {
        normal_file,
        panic_file,
        crash_recovery: json!({
            "completeEvents": recovered_events.len(),
            "terminalRecords": recovered_terminal.len(),
            "refusedSuffixBytes": long_suffix.len(),
        }),
        terminal_backpressure,
        burst: burst.stats,
        emit_p95_micros: p95,
        shutdown_races,
    })
}
