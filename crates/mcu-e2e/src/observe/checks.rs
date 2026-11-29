//! The frozen rust-observe assertions, evaluated with JavaScript's number and text rules.
use crate::ax_fixture::{span, text};
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};

const TITLE: &str = "Protocol fixture";
const LABEL: &str = "Row 0001 protocol fixture";

fn head(text: &str) -> String {
    text.chars().take(240).collect()
}
fn rows(data: &Value) -> Result<&Vec<Value>> {
    data["elements"]
        .as_array()
        .context("observation has no element array")
}
fn at_least(value: &Value, floor: f64) -> bool {
    value.as_f64().is_some_and(|n| n >= floor)
}
fn window(rows: &[Value]) -> Option<&Value> {
    rows.iter().find(|e| e["role"] == "AXWindow")
}
fn titled(rows: &[Value]) -> Option<&Value> {
    rows.iter().find(|e| e["title"] == TITLE)
}
fn label(rows: &[Value]) -> Option<&Value> {
    rows.iter()
        .find(|e| e["value"].as_str().is_some_and(|v| v.starts_with(LABEL)))
}
fn ok_data(result: &Value) -> Result<&Value> {
    ensure!(
        result.pointer("/structuredContent/ok") == Some(&Value::Bool(true)),
        "structuredContent is not a successful result"
    );
    result
        .pointer("/structuredContent/data")
        .filter(|data| data.is_object())
        .context("structuredContent keeps no typed observation")
}
fn same_id(again: Option<&Value>, first: Option<&Value>) -> bool {
    let id = |row: Option<&Value>| row.and_then(|e| e["elementId"].as_str().map(str::to_owned));
    id(first).is_some() && id(again) == id(first)
}

/// The default call: compact text plus the bounded, typed, parent-ordered tree of the fixture.
pub(super) fn tree(result: &Value, bundle: &str, pid: i32) -> Result<Value> {
    let body = text(result)?;
    ensure!(
        body.starts_with(&format!(
            "Protocol Fixture ({bundle}, pid {pid}) observationId="
        )),
        "default output is not the compact production text form: {}",
        head(body)
    );
    let data = ok_data(result)?;
    let app = &data["app"];
    ensure!(
        app["pid"].as_f64() == Some(f64::from(pid))
            && app["name"] == "Protocol Fixture"
            && app["bundleId"] == bundle,
        "observed app is not the launched fixture (pid {pid}): {app}"
    );
    ensure!(
        data["contentPolicy"] == "scalar_values_secure_redacted",
        "unexpected content policy {}",
        data["contentPolicy"]
    );
    ensure!(
        data["expiresInSeconds"].as_f64() == Some(60.0),
        "unexpected lifetime {}",
        data["expiresInSeconds"]
    );
    ensure!(
        data["observedAt"]
            .as_str()
            .is_some_and(|at| chrono::DateTime::parse_from_rfc3339(at).is_ok()),
        "observedAt is not an ISO timestamp: {}",
        data["observedAt"]
    );
    let rows = rows(data)?;
    ensure!(
        rows.len() == 80,
        "the configured node bound is not enforced: {} elements",
        rows.len()
    );
    ensure!(
        data["truncated"] == true,
        "the large fixture does not report truncation"
    );
    let window = window(rows).context("the real window is absent")?;
    ensure!(
        at_least(&window["bounds"]["width"], 500.0) && at_least(&window["bounds"]["height"], 400.0),
        "the window has no validated AX frame: {window}"
    );
    ensure!(titled(rows).is_some(), "the real window title is absent");
    let label = label(rows).context("fixture labels are not read through Accessibility")?;
    ensure!(
        ["width", "height"]
            .iter()
            .all(|side| label["bounds"][side].as_f64().is_some_and(|n| n > 0.0)),
        "static text has no validated AX frame: {label}"
    );
    ensure!(
        rows.iter().all(|e| e.as_object().is_some_and(|row| {
            !["id", "parentId", "frame"]
                .iter()
                .any(|legacy| row.contains_key(*legacy))
        })),
        "structured elements do not use production elementId/parent/bounds names"
    );
    for (index, element) in rows.iter().enumerate() {
        let depth = element["depth"].as_f64();
        if depth == Some(0.0) {
            ensure!(
                element.get("parent").is_none(),
                "a root element names a parent: {element}"
            );
            continue;
        }
        let wanted = match element.get("parent") {
            Some(parent) if !parent.is_null() => parent.clone(),
            _ => json!(""),
        };
        // A JavaScript Map keeps the last element stored under a repeated identifier.
        let parent = rows
            .iter()
            .rposition(|e| e.get("elementId") == Some(&wanted))
            .with_context(|| format!("parent does not precede child: {element}"))?;
        ensure!(
            rows[parent]["depth"]
                .as_f64()
                .zip(depth)
                .is_some_and(|(above, below)| above == below - 1.0)
                && parent < index,
            "parent is not one level above and before its child: {element}"
        );
    }
    Ok(data.clone())
}

/// The explicit JSON call: stable identifiers, full typed structure and a compact text body.
pub(super) fn repeated(result: &Value, first: &Value) -> Result<Value> {
    let output: Value =
        serde_json::from_str(text(result)?).context("explicit JSON output is not JSON")?;
    ensure!(output["ok"] == true, "explicit JSON output is not ok");
    let compact = &output["data"];
    let typed = ok_data(result)?;
    ensure!(
        compact.is_object()
            && typed["observationId"].is_string()
            && typed["observationId"] == compact["observationId"],
        "text and structured results name different observations"
    );
    ensure!(
        rows(typed)?
            .iter()
            .all(|e| e["depth"].is_number() && e["secure"].is_boolean()),
        "structuredContent does not keep full typed element fields"
    );
    let (again, first) = (rows(compact)?, rows(first)?);
    ensure!(
        same_id(titled(again), window(first)),
        "the window changed its element identifier between observations"
    );
    ensure!(
        same_id(label(again), label(first)),
        "the first label changed its element identifier between observations"
    );
    ensure!(
        again.iter().all(|e| e.as_object().is_some_and(|row| {
            !row.contains_key("depth")
                && row.get("secure") != Some(&Value::Bool(false))
                && row.get("enabled") != Some(&Value::Bool(true))
        })),
        "explicit JSON keeps default-valued presentation fields"
    );
    Ok(compact.clone())
}

/// The interactive filter changes presentation only and keeps the window anchor.
pub(super) fn interactive(result: &Value) -> Result<Value> {
    let body = text(result)?;
    ensure!(
        body.contains("interactive elements (1 of 80):")
            && body.contains("AXWindow")
            && !body.contains("AXStaticText"),
        "interactive text is not the single window anchor of 80 elements"
    );
    let data = ok_data(result)?;
    let rows = rows(data)?;
    ensure!(
        rows.len() == 1 && rows[0]["role"] == "AXWindow",
        "interactive filtering did not keep exactly the window anchor"
    );
    let typed = js_json_len(&result["structuredContent"]);
    ensure!(
        body.len() < typed,
        "compact text ({} bytes) is not smaller than the full typed result ({typed} bytes)",
        body.len()
    );
    let first = data["windows"]
        .as_array()
        .and_then(|windows| windows.first())
        .context("the observation includes no real app windows")?;
    ensure!(
        first["windowId"].as_f64().is_some_and(|id| id > 0.0)
            && first["title"] == TITLE
            && at_least(&first["bounds"]["Width"], 500.0)
            && first["onScreen"].is_boolean(),
        "the first window is not the fixture window: {first}"
    );
    Ok(data.clone())
}

/// Capture metadata and the decoded PNG bytes of the fixture window.
pub(super) fn capture(result: &Value) -> Result<(Value, Vec<u8>)> {
    let metadata = serde_json::from_str(text(result)?).context("capture metadata is not JSON")?;
    let image = result["content"]
        .as_array()
        .and_then(|content| content.iter().find(|item| item["type"] == "image"))
        .context("capture returned no image")?;
    ensure!(
        image["mimeType"] == "image/png",
        "capture is {}, not image/png",
        image["mimeType"]
    );
    let png = base64(image["data"].as_str().unwrap_or_default());
    ensure!(
        png.starts_with(b"\x89PNG\r\n\x1a\n"),
        "capture lacks the PNG signature"
    );
    ensure!(
        png.len() > 10_000,
        "Rust capture is empty ({} bytes)",
        png.len()
    );
    Ok((metadata, png))
}

/// Pixels read back by Vision must show the fixture's own label text.
pub(super) fn pixels(recognized: &Value) -> Result<()> {
    // JavaScript's non-Unicode `/i` folds ASCII letters only.
    ensure!(
        recognized
            .as_array()
            .context("recognized text is not a list")?
            .iter()
            .filter_map(Value::as_str)
            .any(|line| line.to_ascii_lowercase().contains("protocol fixture label")),
        "Rust window capture does not contain real fixture pixels: {recognized}"
    );
    Ok(())
}

/// Telemetry carries the element bound and the image size, never the content.
pub(super) fn trace(raw: &str) -> Result<usize> {
    let events = raw
        .trim()
        .split('\n')
        .map(serde_json::from_str)
        .collect::<Result<Vec<Value>, _>>()
        .context("trace is empty or has a line that is not JSON")?;
    ensure!(
        events
            .iter()
            .any(|e| span(e, "engine.observe") && e["fields"]["elements"].as_f64() == Some(80.0)),
        "trace does not record the bounded native observation"
    );
    ensure!(
        events.iter().any(|e| {
            let bytes = &e["fields"]["pngBytes"];
            // `Number()` also accepts a decimal string.
            span(e, "engine.capture")
                && bytes
                    .as_f64()
                    .or_else(|| bytes.as_str().and_then(|s| s.trim().parse().ok()))
                    .is_some_and(|n| n > 10_000.0)
        }),
        "trace does not record the Rust window capture"
    );
    Ok(events.len())
}

/// Node's `Buffer.from(text, "base64")`: either alphabet, padding ends the data, other bytes are skipped.
fn base64(text: &str) -> Vec<u8> {
    let mut out = Vec::with_capacity(text.len() / 4 * 3);
    let (mut held, mut bits) = (0u32, 0u8);
    for byte in text.bytes() {
        let six = match byte {
            b'A'..=b'Z' => byte - b'A',
            b'a'..=b'z' => byte - b'a' + 26,
            b'0'..=b'9' => byte - b'0' + 52,
            b'+' | b'-' => 62,
            b'/' | b'_' => 63,
            b'=' => break,
            _ => continue,
        };
        held = (held << 6 | u32::from(six)) & 0xffff;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((held >> bits) as u8);
        }
    }
    out
}

/// UTF-8 length of `JSON.stringify(value)`. Serde keeps `520.0`; JavaScript prints `520`.
fn js_json_len(value: &Value) -> usize {
    let quoted = |text: &str| Value::from(text).to_string().len();
    match value {
        Value::Number(n) => js_number(n.as_f64().unwrap_or_default()).len(),
        Value::Array(items) => {
            2 + items.len().saturating_sub(1) + items.iter().map(js_json_len).sum::<usize>()
        }
        Value::Object(fields) => {
            2 + fields.len().saturating_sub(1)
                + fields
                    .iter()
                    .map(|(key, item)| quoted(key) + 1 + js_json_len(item))
                    .sum::<usize>()
        }
        scalar => scalar.to_string().len(),
    }
}

/// ECMAScript `Number::toString` over the shortest round-trip digits.
fn js_number(value: f64) -> String {
    if value == 0.0 {
        return "0".to_owned();
    }
    let scientific = format!("{:e}", value.abs());
    let (mantissa, exponent) = scientific.split_once('e').unwrap_or((&scientific, "0"));
    let digits = mantissa.replace('.', "");
    let (count, point) = (
        digits.len() as i32,
        exponent.parse::<i32>().unwrap_or_default() + 1,
    );
    let body = if (count..=21).contains(&point) {
        format!("{digits}{}", "0".repeat((point - count) as usize))
    } else if (1..=21).contains(&point) {
        let (whole, fraction) = digits.split_at(point as usize);
        format!("{whole}.{fraction}")
    } else if (-5..=0).contains(&point) {
        format!("0.{}{digits}", "0".repeat(-point as usize))
    } else {
        let (lead, rest) = digits.split_at(1);
        let dot = if rest.is_empty() { "" } else { "." };
        let sign = if point > 0 { '+' } else { '-' };
        format!("{lead}{dot}{rest}e{sign}{}", (point - 1).abs())
    };
    if value < 0.0 {
        format!("-{body}")
    } else {
        body
    }
}
