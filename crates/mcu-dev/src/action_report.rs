//! `action-report`: the Markdown companion of a saved Rust action benchmark result, which
//! `e2e/rust-action-bench.ts` writes as `report.md` (formerly `actionPerfReport` in
//! `e2e/rust-action-bench-report.ts`). JSON in, the report as one JSON string out. Formatting
//! only: it reads no file and collects nothing.
//!
//! The input is the result as the bench saves it, or any other JSON. Every value is turned into
//! text the way the TypeScript template did it, so a report made here has the same bytes as one
//! made there from the same JSON, including for missing, null and mistyped fields. Where the
//! TypeScript threw (a property read on a missing or null object, a list that is not a list),
//! this returns an error instead of a report.
use anyhow::{Result, anyhow, bail};
use serde_json::Value;

/// A value as the TypeScript saw it: present in the JSON, or absent (`undefined`).
#[derive(Clone, Copy)]
enum Js<'a> {
    Undefined,
    Value(&'a Value),
}
use Js::{Undefined, Value as V};

/// `base.key` where the TypeScript threw on a missing or null base.
fn get<'a>(base: Js<'a>, key: &str) -> Result<Js<'a>> {
    match base {
        Undefined | V(Value::Null) => bail!("cannot read {key} of a missing or null value"),
        V(value) => Ok(lookup(value, key)),
    }
}

/// A property read on a present, non-null value. Only objects and list indexes yield data the
/// report can use; any other property of a primitive, a list or a built-in is reported the same
/// way as an absent one by every expression that reads it.
fn lookup<'a>(value: &'a Value, key: &str) -> Js<'a> {
    match value {
        Value::Object(map) => map.get(key).map_or(Undefined, V),
        Value::Array(items) => index(key).and_then(|at| items.get(at)).map_or(Undefined, V),
        _ => Undefined,
    }
}

/// A canonical list index: decimal digits with no leading zero, below 2^32 - 1.
fn index(key: &str) -> Option<usize> {
    let ok = !key.is_empty()
        && key.bytes().all(|b| b.is_ascii_digit())
        && (key == "0" || !key.starts_with('0'));
    let at: u64 = if ok { key.parse().ok()? } else { return None };
    (at < u64::from(u32::MAX)).then_some(at as usize)
}

/// `base?.key`
fn optional<'a>(base: Js<'a>, key: &str) -> Js<'a> {
    match base {
        Undefined | V(Value::Null) => Undefined,
        V(value) => lookup(value, key),
    }
}

fn nullish(value: Js<'_>) -> bool {
    matches!(value, Undefined | V(Value::Null))
}

fn truthy(value: Js<'_>) -> bool {
    match value {
        Undefined | V(Value::Null) => false,
        V(Value::Bool(b)) => *b,
        V(Value::Number(n)) => n.as_f64().is_some_and(|x| x != 0.0 && !x.is_nan()),
        V(Value::String(s)) => !s.is_empty(),
        V(_) => true,
    }
}

/// `a === b` for values read from one JSON document: objects and lists are never the same object.
fn strict_equal(a: Js<'_>, b: Js<'_>) -> bool {
    match (a, b) {
        (Undefined, Undefined) => true,
        (V(Value::Null), V(Value::Null)) => true,
        (V(Value::Bool(x)), V(Value::Bool(y))) => x == y,
        (V(Value::Number(x)), V(Value::Number(y))) => x.as_f64() == y.as_f64(),
        (V(Value::String(x)), V(Value::String(y))) => x == y,
        _ => false,
    }
}

fn is_str(value: Js<'_>, text: &str) -> bool {
    matches!(value, V(Value::String(s)) if s == text)
}

fn is_bool(value: Js<'_>, flag: bool) -> bool {
    matches!(value, V(Value::Bool(b)) if *b == flag)
}

/// `Number.prototype.toString()` for a finite double: shortest digits that read back exactly,
/// in fixed notation from 1e-6 up to below 1e21 and exponent notation outside that range.
fn number(x: f64) -> String {
    if x == 0.0 {
        return "0".into();
    }
    if !x.is_finite() {
        return if x.is_nan() {
            "NaN"
        } else if x > 0.0 {
            "Infinity"
        } else {
            "-Infinity"
        }
        .into();
    }
    let shortest = format!("{:e}", x.abs());
    let (mantissa, exponent) = shortest.split_once('e').unwrap_or((&shortest, "0"));
    let digits: String = mantissa.chars().filter(|c| *c != '.').collect();
    let k = digits.len() as i64;
    let n = exponent.parse::<i64>().unwrap_or(0) + 1;
    let body = if k <= n && n <= 21 {
        format!("{digits}{}", "0".repeat((n - k) as usize))
    } else if 0 < n && n <= 21 {
        format!("{}.{}", &digits[..n as usize], &digits[n as usize..])
    } else if -6 < n && n <= 0 {
        format!("0.{}{digits}", "0".repeat((-n) as usize))
    } else {
        let sign = if n - 1 < 0 { '-' } else { '+' };
        let power = (n - 1).abs();
        if k == 1 {
            format!("{digits}e{sign}{power}")
        } else {
            format!("{}.{}e{sign}{power}", &digits[..1], &digits[1..])
        }
    };
    if x < 0.0 { format!("-{body}") } else { body }
}

/// `${value}`: what a template literal printed for the value.
fn text(value: Js<'_>) -> String {
    match value {
        Undefined => "undefined".into(),
        V(value) => plain(value),
    }
}

fn plain(value: &Value) -> String {
    match value {
        Value::Null => "null".into(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => number(n.as_f64().unwrap_or(f64::NAN)),
        Value::String(s) => s.clone(),
        // A list prints its elements joined by commas, null ones as nothing.
        Value::Array(items) => items
            .iter()
            .map(|item| match item {
                Value::Null => String::new(),
                other => plain(other),
            })
            .collect::<Vec<_>>()
            .join(","),
        Value::Object(_) => "[object Object]".into(),
    }
}

/// The list a method like `.filter` was called on; anything else made the TypeScript throw.
fn list<'a>(value: Js<'a>, what: &str) -> Result<&'a [Value]> {
    match value {
        V(Value::Array(items)) => Ok(items),
        _ => bail!("{what} is not a list"),
    }
}

/// What `for (const x of value)` visited; anything that is neither a list nor a string threw.
fn each(value: Js<'_>, what: &str) -> Result<Vec<Value>> {
    match value {
        V(Value::Array(items)) => Ok(items.clone()),
        V(Value::String(s)) => Ok(s.chars().map(|c| Value::String(c.to_string())).collect()),
        _ => bail!("{what} cannot be iterated"),
    }
}

/// `format(value)`: three timings, or `unavailable` when there are none.
fn stats(value: Js<'_>) -> Result<String> {
    if !truthy(value) {
        return Ok("unavailable".into());
    }
    Ok(format!(
        "{}/{}/{}",
        text(get(value, "p50")?),
        text(get(value, "p95")?),
        text(get(value, "max")?)
    ))
}

/// `x ?? null`
fn or_null(value: Js<'_>) -> Js<'_> {
    if nullish(value) {
        V(&Value::Null)
    } else {
        value
    }
}

fn report(result: &Value) -> Result<String> {
    let result = V(result);
    let metadata = get(result, "metadata")?;
    let git = get(metadata, "git")?;
    let vm = get(metadata, "vm")?;
    let build = get(metadata, "build")?;
    let role = get(metadata, "role")?;
    let mut lines: Vec<String> = vec![
        format!("# Rust action performance ({})", text(get(result, "outcome")?)),
        String::new(),
        format!(
            "Commit: `{}` ({}, {}{})",
            text(get(git, "commit")?),
            text(role),
            text(get(git, "branch")?),
            if truthy(get(git, "dirty")?) { ", dirty" } else { "" }
        ),
        format!(
            "VM: {}, macOS {} ({}), {}",
            text(get(vm, "id")?),
            text(get(vm, "os")?),
            text(get(vm, "build")?),
            text(get(vm, "arch")?)
        ),
        format!("Created: {}", text(get(result, "createdAt")?)),
        format!(
            "Build provenance: {} (version {}, verified {}, host build {} ms)",
            text(get(build, "manifestPath")?),
            text(get(build, "manifestVersion")?),
            text(get(build, "verified")?),
            text(get(build, "wallMs")?)
        ),
        String::new(),
        "One warmup and twenty measured actions per scenario. Timings are milliseconds; p50/p95 use nearest rank.".into(),
        "A passing run proves sample integrity. Compare it with a fresh main run using rust-action-perf-gate.ts for speed budgets.".into(),
        String::new(),
        "| Scenario | Valid measured | Wall p50/p95/max | Dispatch p50/p95/max | Settle p50/p95/max |".into(),
        "| --- | ---: | --- | --- | --- |".into(),
    ];
    for scenario in each(get(result, "scenarios")?, "scenarios")? {
        let scenario = V(&scenario);
        let samples = list(get(result, "samples")?, "samples")?;
        let rows: Vec<&Value> = {
            let mut rows = Vec::new();
            for row in samples {
                if strict_equal(get(V(row), "scenario")?, scenario)
                    && !truthy(get(V(row), "warmup")?)
                {
                    rows.push(row);
                }
            }
            rows
        };
        // `result.summary[scenario]`: the key is the scenario as text.
        let key = text(scenario);
        let summary = get(get(result, "summary")?, &key)?;
        let mut valid = 0;
        for row in &rows {
            if truthy(get(V(row), "ok")?) {
                valid += 1;
            }
        }
        lines.push(format!(
            "| {} | {}/20 | {} | {} | {} |",
            key,
            valid,
            stats(or_null(optional(summary, "wallMs")))?,
            stats(or_null(optional(summary, "dispatchMs")))?,
            stats(or_null(optional(summary, "settleMs")))?
        ));
    }
    if is_str(role, "main") {
        let samples = list(get(result, "samples")?, "samples")?;
        let mut returned = Vec::new();
        for row in samples {
            let row = V(row);
            if !truthy(get(row, "warmup")?) && truthy(get(row, "ok")?) && {
                let scenario = get(row, "scenario")?;
                is_str(scenario, "immediate") || is_str(scenario, "delayed")
            } {
                returned.push(row);
            }
        }
        let mut generations = Vec::new();
        for row in &returned {
            generations.push(get(get(*row, "fixture")?, "returnedMatchesGeneration")?);
        }
        let matched = generations.iter().filter(|g| is_bool(**g, true)).count();
        let stale = generations.iter().filter(|g| is_bool(**g, false)).count();
        let unavailable = generations
            .iter()
            .filter(|g| matches!(g, V(Value::Null)))
            .count();
        lines.push(String::new());
        lines.push(format!(
            "Legacy returned generation: {matched} matched; {stale} stale; {unavailable} unavailable (measured immediate/delayed)."
        ));
    }
    let summary_root = get(result, "summary")?;
    let later = optional(get(summary_root, "hung-later")?, "faultCoverage");
    let covered = |key: &str| {
        let value = optional(later, key);
        if nullish(value) {
            "0".to_string()
        } else {
            text(value)
        }
    };
    lines.push(String::new());
    lines.push(format!(
        "Hung-later read coverage: {}/20 actual stalls; {}/20 safe caps; {}/20 early authority; {}/20 other. {}",
        covered("actualMeasured"),
        covered("safeCapMeasured"),
        covered("earlyAuthorityMeasured"),
        covered("otherMeasured"),
        if is_str(role, "candidate") {
            "At least 10 actual stalls required."
        } else {
            "Legacy baseline is observational."
        }
    ));
    let failure = get(result, "failure")?;
    if truthy(failure) {
        lines.push(String::new());
        lines.push(format!("Failure: {}", text(failure)));
    }
    let samples = list(get(result, "samples")?, "samples")?;
    let mut failed = Vec::new();
    for row in samples {
        if !truthy(get(V(row), "ok")?) {
            failed.push(V(row));
        }
    }
    if !failed.is_empty() {
        lines.push(String::new());
        lines.push("## Failed samples".into());
        lines.push(String::new());
        for row in failed {
            let error = get(row, "error")?;
            lines.push(format!(
                "- {} #{}{}: {}",
                text(get(row, "scenario")?),
                text(get(row, "iteration")?),
                if truthy(get(row, "warmup")?) {
                    " (warmup)"
                } else {
                    ""
                },
                if nullish(error) {
                    "missing result".to_string()
                } else {
                    text(error)
                }
            ));
        }
    }
    lines.push(String::new());
    lines.push(
        "Full timings, outcomes, fixture generations and delivery are in result.json.".into(),
    );
    lines.push(String::new());
    Ok(lines.join("\n"))
}

pub(super) fn run(input: Value) -> Result<Value> {
    report(&input)
        .map(Value::String)
        .map_err(|error| anyhow!("action-report: {error}"))
}
