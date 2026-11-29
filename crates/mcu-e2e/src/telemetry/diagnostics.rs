//! The bounded diagnostics reader over this run's logs and over inputs built to mislead it.
use super::{
    LONG, Probe, SCAN_BUDGET, SENTINEL, private_file, process::succeed, trace::terminal_path,
};
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::{
    fs,
    path::{Path, PathBuf},
    process::Command,
};

/// Returns the manifest's inputs by name, in the order their results are indexed.
pub(super) fn check(
    probe: &Probe,
    artifact: &Path,
    normal_file: PathBuf,
    panic_file: PathBuf,
    broad_file: PathBuf,
    fifo_file: PathBuf,
) -> Result<Vec<String>> {
    let directory = probe.directory.clone();
    let at = |name: &str| directory.join(name);
    let malformed = at("malformed.jsonl");
    private_file(
        &malformed,
        format!(
            "not json\n{{\"schemaVersion\":2,\"level\":\"error\",\"event\":\"{SENTINEL}\",\"fields\":{{\"text\":\"{SENTINEL}\"}}}}\n{}\n",
            "x".repeat(20_000)
        )
        .as_bytes(),
    )?;
    let legacy = at("legacy.jsonl");
    private_file(
        &legacy,
        format!(
            "{{\"schemaVersion\":1,\"event\":\"span_end\",\"droppedBefore\":7,\"fields\":{{\"outcome\":\"abandoned\",\"text\":\"{SENTINEL}\"}}}}\n{{\"schemaVersion\":1,\"event\":\"span_end\",\"droppedBefore\":5,\"fields\":{{\"outcome\":\"success\"}}}}\n"
        )
        .as_bytes(),
    )?;
    let oversized = at("oversized.jsonl");
    private_file(&oversized, &vec![b'x'; SCAN_BUDGET + 1])?;
    // A final JSON object is uncommitted until its newline arrives. Neither a torn write nor
    // the scan budget landing exactly after `}` may manufacture a clean exit in diagnostics.
    let committed_exit = "{\"schemaVersion\":2,\"event\":\"process_exit\",\"reason\":\"clean\"}";
    let torn = at("diagnostic-torn.jsonl");
    private_file(
        &torn,
        format!("{committed_exit}\n{committed_exit}").as_bytes(),
    )?;
    let partial = at("diagnostic-partial.jsonl");
    private_file(
        &partial,
        format!("{committed_exit}\n{{\"schemaVersion\":").as_bytes(),
    )?;
    let cutoff = at("diagnostic-cutoff.jsonl");
    private_file(
        &cutoff,
        format!(
            "{}\n{committed_exit}\n",
            " ".repeat(SCAN_BUDGET - committed_exit.len() - 1)
        )
        .as_bytes(),
    )?;
    let diagnostic_paths = [
        normal_file.clone(),
        terminal_path(&normal_file),
        terminal_path(&panic_file),
        malformed,
        broad_file,
        legacy.clone(),
        oversized,
        fifo_file,
        torn,
        partial,
        cutoff,
    ];
    let manifest = succeed(
        Command::new(&probe.binary)
            .arg("diagnostics")
            .args(&diagnostic_paths),
        Some(LONG),
    )?
    .stdout;
    let diagnostics: Value = serde_json::from_str(&manifest).context("diagnostics manifest")?;
    let file = |index: usize, member: &str| &diagnostics["files"][index][member];
    let expect = |index: usize, member: &str, want: Value| -> Result<()> {
        ensure!(
            *file(index, member) == want,
            "diagnostics.files[{index}].{member} is {}, expected {want}",
            file(index, member)
        );
        Ok(())
    };
    ensure!(
        diagnostics["schemaVersion"] == 1 && diagnostics["telemetrySchemaVersion"] == 2,
        "unexpected diagnostics schema"
    );
    expect(2, "panics", json!(1))?;
    expect(3, "malformedRecords", json!(2))?;
    expect(3, "errorRecords", json!(1))?;
    expect(4, "readable", json!(false))?;
    expect(5, "abandonedSpans", json!(1))?;
    expect(5, "maxDroppedEvents", json!(12))?;
    expect(6, "truncated", json!(true))?;
    expect(6, "bytesScanned", json!(SCAN_BUDGET))?;
    expect(7, "readable", json!(false))?;
    for index in [8, 9] {
        expect(index, "readable", json!(true))?;
        expect(index, "truncated", json!(true))?;
        expect(index, "records", json!(1))?;
        expect(index, "cleanExits", json!(1))?;
        expect(index, "malformedRecords", json!(0))?;
    }
    expect(10, "readable", json!(true))?;
    expect(10, "truncated", json!(true))?;
    expect(10, "bytesScanned", json!(SCAN_BUDGET))?;
    expect(10, "records", json!(0))?;
    expect(10, "cleanExits", json!(0))?;
    expect(10, "malformedRecords", json!(1))?;
    let bounded: Value = serde_json::from_str(
        &succeed(
            Command::new(&probe.binary)
                .arg("diagnostics")
                .args(std::iter::repeat_n(&legacy, 67)),
            Some(LONG),
        )?
        .stdout,
    )?;
    ensure!(
        bounded["files"].as_array().map(Vec::len) == Some(64) && bounded["omittedFiles"] == 3,
        "diagnostics did not stop at 64 files with 3 omitted"
    );
    let compact = serde_json::to_string(&diagnostics)?;
    ensure!(
        !compact.contains(SENTINEL) && !compact.contains(&*directory.to_string_lossy()),
        "the diagnostics manifest holds private text or the private path"
    );
    let mut pretty = serde_json::to_vec_pretty(&diagnostics)?;
    pretty.push(b'\n');
    fs::write(artifact.join("diagnostics.json"), pretty)?;
    Ok(diagnostic_paths
        .iter()
        .map(|path| probe.private_name(path))
        .collect())
}
