//! Guest helper compilation: reuse, same-timestamp invalidation, corruption and failure.
use super::{DEVELOPER, Output, Suite, capture, matches};
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::{
    fs,
    path::Path,
    process::Command,
    time::{Duration, UNIX_EPOCH},
};

// 2026-01-01T00:00:00Z, the frozen suite's fixed modification time.
const FIXED_TIME: Duration = Duration::from_secs(1_767_225_600);

// JavaScript truthiness, which is how the frozen suite read `cacheHit`.
fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(flag) => *flag,
        Value::Number(number) => number.as_f64().is_some_and(|n| n != 0.0),
        Value::String(text) => !text.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

fn pin_times(path: &Path) -> Result<()> {
    let time = UNIX_EPOCH + FIXED_TIME;
    let times = fs::FileTimes::new().set_accessed(time).set_modified(time);
    Ok(fs::File::options()
        .write(true)
        .open(path)?
        .set_times(times)?)
}

fn helper(suite: &Suite, source: &Path, events: &Path) -> Result<Output> {
    capture(
        Command::new(&suite.driver)
            .args(["guest-helper", "probe"])
            .arg(source)
            .arg(events)
            .current_dir(&suite.project),
        DEVELOPER,
    )
}

fn compile(suite: &Suite, source: &Path, events: &Path) -> Result<String> {
    let result = helper(suite, source, events)?;
    ensure!(result.exit == 0, "guest-helper: {}", result.text());
    Ok(result.stdout.trim().to_owned())
}

fn prints(suite: &Suite, binary: &str, expected: &str) -> Result<()> {
    let result = capture(Command::new(binary).current_dir(&suite.project), DEVELOPER)?;
    let output = result.text();
    ensure!(
        matches(expected, &output)?,
        "{binary} printed {output:?}, expected {expected}"
    );
    Ok(())
}

pub(super) fn verify(suite: &mut Suite) -> Result<Vec<Value>> {
    let source = suite.artifact.join("probe.swift");
    let events = suite.artifact.join("helper-cache.jsonl");
    // Count only this run's events when the checkout kept an earlier run's log.
    match fs::remove_file(&events) {
        Err(error) if error.kind() != std::io::ErrorKind::NotFound => return Err(error.into()),
        _ => {}
    }
    fs::write(&source, "print(\"helper-v1\")\n")?;
    let first = compile(suite, &source, &events)?;
    prints(suite, &first, "helper-v1")?;
    compile(suite, &source, &events)?;

    pin_times(&source)?;
    fs::write(&source, "print(\"helper-v2\")\n")?;
    pin_times(&source)?;
    let changed = compile(suite, &source, &events)?;
    prints(suite, &changed, "helper-v2")?;
    fs::write(&changed, "corrupt cache")?;
    compile(suite, &source, &events)?;
    prints(suite, &changed, "helper-v2")?;

    fs::write(&source, "this is invalid Swift\n")?;
    let failed = helper(suite, &source, &events)?;
    ensure!(
        failed.exit != 0,
        "invalid Swift compiled: {}",
        failed.text()
    );
    suite.records.push(json!({
        "args": ["helper-invalid-compile"],
        "exit": failed.exit,
        "stdout": failed.stdout,
        "stderr": failed.stderr,
        "output": failed.text(),
    }));

    let logs = fs::read_to_string(&events)?
        .trim()
        .split('\n')
        .map(|line| serde_json::from_str(line).context("helper event is not JSON"))
        .collect::<Result<Vec<Value>>>()?;
    ensure!(
        logs.len() == 4,
        "expected four helper events, found {}",
        logs.len()
    );
    ensure!(
        truthy(&logs[1]["cacheHit"]),
        "the unchanged helper was rebuilt"
    );
    ensure!(
        !truthy(&logs[2]["cacheHit"]) && !truthy(&logs[3]["cacheHit"]),
        "a changed or corrupt helper was served from the cache"
    );
    let role = Path::new(&first)
        .parent()
        .context("helper path has no directory")?;
    let mut helpers = 0;
    for entry in fs::read_dir(role)? {
        helpers += usize::from(entry?.file_name() == "helper");
    }
    ensure!(helpers == 1, "the role holds {helpers} cached helpers");
    Ok(logs)
}
