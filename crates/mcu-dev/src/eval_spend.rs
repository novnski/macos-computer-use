//! The shared benchmark spend ledger behind `bun eval/runner.ts spend`, with the rules of
//! `readLedger`, `initLedger` and `ledgerStatus` in `eval/lib/spend.ts` at c65e63ee.
//!
//! Input: `{"ledger": <path as the runner resolved it>, "cwd": <the runner's working directory>,
//! "file": <the ledger made absolute>, "init": bool, "amount": <text or null>, "note": <text or
//! null>}`. The path policy of `benchmarkLedgerPath` is applied here as well, before anything is
//! read or written: the one production file, or `MACOS_COMPUTER_USE_BENCHMARK_LEDGER` only with
//! `MACOS_COMPUTER_USE_E2E_VM=1`. A `ledger` other than that path, or a `file` that is not that
//! path resolved from `cwd`, is refused. Output: the status the runner prints, with `runs` as the
//! ledger's own text for that field so the runner can print it exactly as it always did.
//!
//! Failure inventory: a missing ledger read as $0; `--init` replacing a ledger; an edited ledger
//! accepted with another cap, version, a negative or textual amount; an unsettled run reported as
//! settled; a different spend total from a different summing order; a blank or absent amount or
//! note read differently than JavaScript does; bytes that are not UTF-8 refused where JavaScript
//! reads them with replacement characters; a `runs` array refused where JavaScript accepts it.
use anyhow::{Context, Result, anyhow, bail, ensure};
use chrono::{SecondsFormat, Utc};
use indexmap::IndexMap;
use serde_json::{Value, json, value::RawValue};
use std::{
    env, fs,
    io::{ErrorKind, Write},
    os::unix::fs::OpenOptionsExt,
    path::{Component, Path, PathBuf},
};

/// The whole paid benchmark authorization, in dollars. A ledger with any other cap is invalid.
const AUTHORIZED_USD: f64 = 25.0;
const INIT_NEEDS: &str = "--init needs --reconciled-usd <dollars> and --note <text>";
const PRODUCTION_LEDGER: &str = "/Volumes/iulianT7/mcu-vm/benchmark-spend-ledger.json";

/// `benchmarkLedgerPath`: the production file, or the override only inside a test guest.
fn allowed_ledger() -> Result<String> {
    match env::var("MACOS_COMPUTER_USE_BENCHMARK_LEDGER") {
        Ok(path) if !path.is_empty() => {
            ensure!(
                env::var("MACOS_COMPUTER_USE_E2E_VM").as_deref() == Ok("1"),
                "The benchmark ledger path can only change in a test VM"
            );
            Ok(path)
        }
        _ => Ok(PRODUCTION_LEDGER.to_owned()),
    }
}

/// `path.resolve(cwd, ledger)`: joined and normalized lexically, as Node does.
fn resolved(cwd: &Path, ledger: &str) -> PathBuf {
    let mut path = PathBuf::new();
    for part in cwd.join(ledger).components() {
        match part {
            Component::ParentDir => {
                path.pop();
            }
            Component::CurDir => {}
            other => path.push(other),
        }
    }
    path
}

/// `validUsd`: a finite number that is not negative.
fn usd(value: Option<&Value>) -> Option<f64> {
    match value {
        Some(Value::Number(number)) => number.as_f64().filter(|n| n.is_finite() && *n >= 0.0),
        _ => None,
    }
}

/// JavaScript's `String.prototype.trim` whitespace: WhiteSpace and LineTerminator.
fn js_space(c: char) -> bool {
    matches!(
        c,
        '\u{9}' | '\u{A}' | '\u{B}' | '\u{C}' | '\u{D}' | ' ' | '\u{A0}' | '\u{1680}' | '\u{2000}'
            ..='\u{200A}'
                | '\u{2028}'
                | '\u{2029}'
                | '\u{202F}'
                | '\u{205F}'
                | '\u{3000}'
                | '\u{FEFF}'
    )
}

/// `initLedger`: validate, then create the file exclusively, mode 0600, in its byte layout.
fn create(ledger: &str, file: &Path, amount: Option<&str>, note: Option<&str>) -> Result<()> {
    // `Number(flag("reconciled-usd") ?? NaN)` and `flag("note") ?? ""`.
    let reconciled = amount.map_or(f64::NAN, crate::eval_report::js_number);
    let note = note.unwrap_or_default();
    if !(reconciled.is_finite() && reconciled >= 0.0) || note.trim_matches(js_space).is_empty() {
        bail!(INIT_NEEDS);
    }
    let text = format!(
        "{{\n  \"version\": 1,\n  \"capUsd\": 25,\n  \"reconciledPriorUsd\": {},\n  \"reconciledNote\": {},\n  \"createdAt\": \"{}\",\n  \"runs\": {{}}\n}}\n",
        crate::eval_report::js_number_text(reconciled),
        serde_json::to_string(note)?,
        Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true),
    );
    // wx: an existing ledger is never replaced, including by a second --init.
    let mut handle = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(file)
        .map_err(|error| {
            if error.kind() == ErrorKind::AlreadyExists {
                anyhow!("EEXIST: file already exists, open '{ledger}'")
            } else {
                anyhow!("{error}, open '{ledger}'")
            }
        })?;
    handle.write_all(text.as_bytes())?;
    Ok(())
}

/// A property key JavaScript orders first: a canonical array index.
fn index_key(key: &str) -> Option<u32> {
    key.parse::<u32>()
        .ok()
        .filter(|n| *n != u32::MAX && n.to_string() == key)
}

/// `Object.entries(ledger.runs)`: array elements by index, or object keys with array-index keys
/// first in ascending order and the rest in the order the text gives them.
fn entries(runs: &str) -> Option<Vec<(String, Value)>> {
    match runs.as_bytes().first() {
        Some(b'[') => Some(
            serde_json::from_str::<Vec<Value>>(runs)
                .ok()?
                .into_iter()
                .enumerate()
                .map(|(index, run)| (index.to_string(), run))
                .collect(),
        ),
        Some(b'{') => {
            let mut keyed: Vec<(String, Value)> =
                serde_json::from_str::<IndexMap<String, Value>>(runs)
                    .ok()?
                    .into_iter()
                    .collect();
            let mut indexed: Vec<_> = keyed.iter().filter_map(|(key, _)| index_key(key)).collect();
            indexed.sort_unstable();
            let mut ordered = Vec::with_capacity(keyed.len());
            for index in indexed {
                let at = keyed
                    .iter()
                    .position(|(key, _)| index_key(key) == Some(index))?;
                ordered.push(keyed.remove(at));
            }
            ordered.extend(keyed);
            Some(ordered)
        }
        _ => None,
    }
}

/// `readLedger` then `ledgerStatus`.
fn status(ledger: &str, file: &Path) -> Result<Value> {
    let bytes = match fs::read(file) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == ErrorKind::NotFound => bail!(
            "No benchmark spend ledger at {ledger}; no paid run may start. Reconcile prior spending, then run: bun eval/runner.ts spend --init --reconciled-usd <dollars> --note <what was checked>"
        ),
        Err(error) => return Err(error.into()),
    };
    // readFile(path, "utf8") reads bytes that are not UTF-8 with replacement characters.
    let text = String::from_utf8_lossy(&bytes);
    let invalid = || anyhow!("Invalid benchmark spend ledger at {ledger}");
    // A repeated key keeps its first position and its last value, as JSON.parse does.
    let top: IndexMap<String, Box<RawValue>> =
        serde_json::from_str(&text).map_err(|_| invalid())?;
    let field = |key: &str| {
        top.get(key)
            .and_then(|raw| serde_json::from_str::<Value>(raw.get()).ok())
    };
    let is = |key: &str, expected: f64| matches!(field(key), Some(Value::Number(number)) if number.as_f64() == Some(expected));
    if !(is("version", 1.0) && is("capUsd", AUTHORIZED_USD)) {
        return Err(invalid());
    }
    let reconciled = usd(field("reconciledPriorUsd").as_ref()).ok_or_else(invalid)?;
    let runs = top.get("runs").ok_or_else(invalid)?.get();
    let runs_entries = entries(runs).ok_or_else(invalid)?;
    for (_, run) in &runs_entries {
        if !(matches!(run.get("spendComplete"), Some(Value::Bool(_)))
            && usd(run.get("knownSpentUsd")).is_some()
            && usd(run.get("reservedUsd")).is_some())
        {
            return Err(invalid());
        }
    }
    // Reservations are not spending. The order is the TypeScript one: runs first, from zero.
    let known = runs_entries.iter().fold(0.0, |sum, (_, run)| {
        sum + usd(run.get("knownSpentUsd")).unwrap_or_default()
    });
    let spent = reconciled + known;
    let unresolved: Vec<&str> = runs_entries
        .iter()
        .filter(|(_, run)| run.get("spendComplete") != Some(&Value::Bool(true)))
        .map(|(key, _)| key.as_str())
        .collect();
    Ok(json!({
        "capUsd": AUTHORIZED_USD,
        "reconciledPriorUsd": reconciled,
        "spentUsd": spent,
        "remainingUsd": (AUTHORIZED_USD - spent).max(0.0),
        "unresolved": unresolved,
        "runs": runs,
    }))
}

/// The `spend` command's ledger work: create with `init`, then report.
pub(super) fn run(input: Value) -> Result<Value> {
    let text = |key: &str| input.get(key).and_then(Value::as_str);
    let ledger =
        text("ledger").context("eval-spend needs the ledger path as the runner gives it")?;
    // The same path policy as the runner, before anything is read or written.
    ensure!(
        ledger == allowed_ledger()?,
        "eval-spend refuses a ledger path that the benchmark ledger policy does not select"
    );
    let cwd = Path::new(text("cwd").context("eval-spend needs the runner's working directory")?);
    ensure!(
        cwd.is_absolute(),
        "eval-spend needs an absolute working directory"
    );
    let file = resolved(cwd, ledger);
    ensure!(
        text("file").is_none_or(|given| Path::new(given) == file),
        "eval-spend refuses a ledger file that is not the selected path"
    );
    if input.get("init") == Some(&Value::Bool(true)) {
        create(ledger, &file, text("amount"), text("note"))?;
    }
    status(ledger, &file)
}
