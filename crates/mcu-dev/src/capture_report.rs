//! `capture-report`: the Markdown report of one saved capture performance result, as
//! `capturePerfReport` in `e2e/rust-capture-perf-report.ts` at c65e63ee renders it.
//!
//! Input: `{"roles": [...], "result": <JSON.stringify(result)>, "vm": <JSON.stringify(result.vm)>}`.
//! Both texts come from the caller's own `JSON.stringify`, so property order, number text and
//! the `vm` line are exactly what JavaScript produced; an absent text is `undefined`. Output: the
//! report as one JSON string. Formatting only: nothing is read, measured or written here.
//!
//! JavaScript rules kept: `${value}` string coercion, `??`, `?.`, truthiness, `toFixed(3)` with a
//! tie going up, `undefined * 100` as `NaN`, string and array `length`, and every property read
//! that throws in the frozen function fails here too. A lone surrogate half in the result comes
//! back as U+FFFD, the bytes the frozen runner's UTF-8 `writeFile` produced for it.
use crate::eval_report::js::{self, Json};
use anyhow::{Context, Result, bail, ensure};
use serde_json::Value;

/// Names every plain object inherits, and the index-like keys arrays and strings answer.
const INHERITED: &[&str] = &[
    "__proto__",
    "__defineGetter__",
    "__defineSetter__",
    "__lookupGetter__",
    "__lookupSetter__",
    "constructor",
    "hasOwnProperty",
    "isPrototypeOf",
    "propertyIsEnumerable",
    "toLocaleString",
    "toString",
    "valueOf",
    "length",
];

pub(super) fn run(input: Value) -> Result<Value> {
    let roles: Vec<String> = input
        .get("roles")
        .and_then(Value::as_array)
        .context("capture-report needs the protocol's roles")?
        .iter()
        .map(|role| role.as_str().map(str::to_owned))
        .collect::<Option<_>>()
        .context("every role is a string")?;
    for role in &roles {
        ensure!(
            !role.is_empty()
                && !INHERITED.contains(&role.as_str())
                && !role.bytes().all(|b| b.is_ascii_digit()),
            "role {role:?} would read an inherited or indexed property"
        );
    }
    let text = |key: &str| -> Result<Option<&str>> {
        match input.get(key) {
            None => Ok(None),
            Some(Value::String(text)) => Ok(Some(text)),
            Some(_) => bail!("{key} is the caller's JSON.stringify text"),
        }
    };
    let result = text("result")?.map(js::parse).transpose()?;
    let report = report(result.as_ref(), &roles, text("vm")?)?;
    Ok(Value::String(js::encoded(&report)))
}

/// `value[key]`, which throws on `undefined` and `null`.
fn read(value: Option<&Json>, key: &str) -> Result<Option<Json>> {
    Ok(match value {
        None | Some(Json::Null) => {
            let what = if value.is_none() { "undefined" } else { "null" };
            bail!("TypeError: cannot read property {key:?} of {what}")
        }
        Some(Json::Object(_)) => value.and_then(|object| object.get(key)).cloned(),
        Some(Json::String(text)) if key == "length" => {
            Some(Json::Number(js::utf16(text).len() as f64))
        }
        Some(Json::Array(items)) if key == "length" => Some(Json::Number(items.len() as f64)),
        Some(_) => None,
    })
}

/// `value?.[key]`.
fn chain(value: Option<Json>, key: &str) -> Result<Option<Json>> {
    match value {
        None | Some(Json::Null) => Ok(None),
        some => read(some.as_ref(), key),
    }
}

/// An object whose own `toString` is not callable (JSON cannot hold a function) has no
/// primitive value, so both string and number coercion throw. Arrays coerce their items.
fn coercible(value: &Json) -> Result<()> {
    match value {
        Json::Object(entries) => ensure!(
            !entries.iter().any(|(key, _)| key == "toString"),
            "TypeError: cannot convert object to primitive value"
        ),
        Json::Array(items) => items.iter().try_for_each(coercible)?,
        _ => {}
    }
    Ok(())
}

/// `${value}`.
fn text(value: Option<&Json>) -> Result<String> {
    value.map(coercible).transpose()?;
    Ok(js::string_or_undefined(value))
}

/// `${value ?? fallback}`.
fn text_or(value: Option<Json>, fallback: &str) -> Result<String> {
    match js::present(value.as_ref()) {
        None => Ok(fallback.into()),
        some => text(some),
    }
}

/// `value.toFixed(3)`, which only a number has.
fn fixed(value: Option<Json>) -> Result<String> {
    match value {
        Some(Json::Number(number)) => Ok(js::fixed(number, 3)),
        _ => bail!("TypeError: toFixed is not a function"),
    }
}

/// `value.key` read twice: `value.outer.inner`.
fn path(value: Option<&Json>, outer: &str, inner: &str) -> Result<Option<Json>> {
    read(read(value, outer)?.as_ref(), inner)
}

fn report(result: Option<&Json>, roles: &[String], vm: Option<&str>) -> Result<String> {
    let mut lines = vec![
        format!(
            "# Rust capture performance: {}",
            text(read(result, "outcome")?.as_ref())?
        ),
        String::new(),
        format!("Run: {}", text(read(result, "runId")?.as_ref())?),
        format!("VM: {}", vm.unwrap_or("undefined")),
        format!(
            "Started: {}; finished: {}",
            text(read(result, "startedAt")?.as_ref())?,
            text_or(read(result, "finishedAt")?, "incomplete")?
        ),
        String::new(),
        "Two live rounds; three warmup pairs then twenty measured pairs per round. Pair order reverses in round two. Nearest-rank quantiles; gate calculations use unrounded values.".into(),
        String::new(),
        "| Product | Source commit | Server SHA-256 |".into(),
        "| --- | --- | --- |".into(),
    ];
    let builds = chain(read(result, "plan")?, "builds")?;
    for role in roles {
        let build = chain(builds.clone(), role)?;
        let commit = chain(chain(build.clone(), "source")?, "commit")?;
        let server = chain(chain(chain(build, "products")?, "mcu-server")?, "sha256")?;
        lines.push(format!(
            "| {role} | {} | {} |",
            text_or(commit, "unavailable")?,
            text_or(server, "unavailable")?
        ));
    }
    let gate = read(result, "gate")?;
    if js::truthy(gate.as_ref()) {
        let gate = gate.as_ref();
        lines.extend([
            String::new(),
            "Forty measured captures per product; six warmups per product excluded from the budgets.".into(),
            String::new(),
            "| Product | Capture p50 / p95 ms | Text / non-image reply max bytes | RSS / footprint snapshot max bytes | Idle / interrupt wakeups per call p50 |".into(),
            "| --- | ---: | ---: | ---: | ---: |".into(),
        ]);
        let summary = read(gate, "summary")?;
        for role in roles {
            let s = read(summary.as_ref(), role)?;
            let s = s.as_ref();
            lines.push(format!(
                "| {role} | {} / {} | {} / {} | {} / {} | {} / {} |",
                fixed(path(s, "wallMs", "p50")?)?,
                fixed(path(s, "wallMs", "p95")?)?,
                text(path(s, "textBytes", "max")?.as_ref())?,
                text(path(s, "nonImageReplyBytes", "max")?.as_ref())?,
                text(path(s, "residentBytes", "max")?.as_ref())?,
                text(path(s, "footprintBytes", "max")?.as_ref())?,
                text(path(s, "packageIdleWakeups", "p50")?.as_ref())?,
                text(path(s, "interruptWakeups", "p50")?.as_ref())?,
            ));
        }
        let spread = read(gate, "baselineSpread")?;
        spread.as_ref().map(coercible).transpose()?;
        let spread = js::number(spread.as_ref()) * 100.0;
        lines.push(String::new());
        lines.push(format!(
            "Baseline round p50 spread: {}%; allowed: 5%. Stable: {}.",
            js::fixed(spread, 3),
            text(read(gate, "stable")?.as_ref())?
        ));
        let checks = read(gate, "checks")?;
        let check = |key: &str| text(read(checks.as_ref(), key)?.as_ref());
        lines.push(format!(
            "Budgets: pooled p50 +5%: {}; both round p50s +5%: {}; text metadata non-growth: {}; non-image reply metadata non-growth: {}.",
            check("p50")?,
            check("roundP50")?,
            check("textBytes")?,
            check("nonImageReplyBytes")?
        ));
    }
    lines.extend([
        String::new(),
        "RSS and footprint are before/after snapshots of each identified embedded-engine server, not allocation totals or peak RSS. Wakeups are process counter deltas. mcu-app is verified but not launched. Runner/fixture accounting is separate; external capture services are excluded. p95/memory/wakeups have no pass threshold.".into(),
    ]);
    let errors = read(result, "errors")?;
    if js::truthy(read(errors.as_ref(), "length")?.as_ref()) {
        let Some(Json::Array(items)) = &errors else {
            bail!("TypeError: result.errors.map is not a function");
        };
        lines.push(String::new());
        lines.push("Failures:".into());
        for item in items {
            lines.push(format!("- {}", text(Some(item))?));
        }
    }
    lines.extend([
        String::new(),
        "result.json contains all ordered samples, warmups, per-sample decoded pixel evidence, sources, pre/post build provenance, manifests, product hashes, target boot UUID, process identities, counters and gate calculations. A pending directory or missing result is incomplete evidence.".into(),
        String::new(),
    ]);
    Ok(lines.join("\n"))
}
