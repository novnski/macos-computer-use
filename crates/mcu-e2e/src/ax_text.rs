//! Text-field operations against the independent AppKit fixture's persisted state.
use crate::ax_fixture::{Lab, elements, observation, observe_ref, refusal, success, text};
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};

pub(super) const UNICODE: &str = "A🙂B🙂C";
pub(super) const INSERT: &str = " Ω🙂";
pub(super) const FIRST: &str = "Keep Ω🙂 this text";
pub(super) const SECOND: &str = "Keep Ω🙂! this text";
const ORIGINAL: &str = "Keep this text";
const PLAIN: &str = "Prefilled field";
const SECRET: &str = "Secret field";

fn field<'a>(observation: &'a Value, description: &str) -> Result<&'a Value> {
    elements(observation)?
        .iter()
        .find(|e| e["description"] == description)
        .with_context(|| format!("missing fixture field {description}"))
}
fn field_args(observation: &Value, description: &str, input: &str) -> Result<Value> {
    let mut args = observe_ref(observation, field(observation, description)?)?;
    args["text"] = json!(input);
    Ok(args)
}
fn select(
    lab: &mut Lab,
    observation: &Value,
    description: &str,
    input: &str,
    context: Option<(&str, &str)>,
) -> Result<Value> {
    let mut args = field_args(observation, description, input)?;
    args["selection"] = json!("text");
    if let Some((prefix, suffix)) = context {
        args["prefix"] = json!(prefix);
        args["suffix"] = json!(suffix);
    }
    lab.tool("mcu_rust_select_text", args)
}
fn range(result: &Value, location: u64, length: u64) -> Result<()> {
    ensure!(
        field(result, PLAIN)?["selectedTextRange"] == json!({"location":location,"length":length}),
        "unexpected AX UTF-16 selection range"
    );
    Ok(())
}
fn unchanged_secure_background(state: &Value, expected: &str) -> Result<()> {
    ensure!(
        state["prefilled"] == expected
            && state["secureUnchanged"] == true
            && state["active"] == false,
        "independent fixture state differs"
    );
    Ok(())
}
pub(super) fn values(lab: &mut Lab) -> Result<Value> {
    let raw = lab.observe_raw(300, 12)?;
    let compact = text(&raw)?;
    ensure!(
        !compact.is_empty() && !compact.contains("hunter2"),
        "compact observation empty or contains fixture secret"
    );
    let obs = observation(&raw)?;
    let app = &obs["app"];
    ensure!(
        obs["contentPolicy"] == "scalar_values_secure_redacted"
            && app["pid"] == lab.app.pid
            && app["bundleId"] == lab.app.bundle
            && app["active"] == false,
        "unexpected observation target or content policy"
    );
    let plain = field(&obs, PLAIN)?;
    ensure!(
        plain["role"] == "AXTextField"
            && plain["secure"] == false
            && plain["settable"] == true
            && plain["value"] == ORIGINAL,
        "incorrect plain scalar field"
    );
    let selection = &plain["selectedTextRange"];
    let end = selection["location"]
        .as_u64()
        .zip(selection["length"].as_u64())
        .and_then(|(a, b)| a.checked_add(b));
    ensure!(
        end.is_some_and(|n| n <= ORIGINAL.encode_utf16().count() as u64),
        "invalid selection in the plain field"
    );
    let secure = field(&obs, SECRET)?;
    ensure!(
        secure["role"] == "AXTextField"
            && secure["subrole"] == "AXSecureTextField"
            && secure["secure"] == true
            && secure["value"] == "[REDACTED]"
            && secure["childCount"] == 0
            && secure.get("settable").is_none()
            && secure.get("selectedTextRange").is_none(),
        "secure scalar metadata or redaction differs"
    );
    unchanged_secure_background(&lab.app.read()?, ORIGINAL)?;
    lab.focus_kept()?;
    Ok(json!({"observation":obs}))
}
pub(super) fn select_text(lab: &mut Lab) -> Result<Value> {
    let obs = lab.observe(300, 12)?;
    ensure!(
        field(&obs, SECRET)?["secure"] == true,
        "missing secure field classification"
    );
    let secure = refusal(
        &select(lab, &obs, SECRET, "anything", None)?,
        "secure_field",
    )?;
    let set = success(&lab.tool("mcu_rust_set_value", field_args(&obs, PLAIN, UNICODE)?)?)?;
    ensure!(
        field(&set, PLAIN)?["value"] == UNICODE,
        "Unicode fixture value differs"
    );
    let selected = success(&select(lab, &set, PLAIN, "B", Some(("A🙂", "🙂C")))?)?;
    ensure!(
        selected["action"] == "AXSelectText" && selected["effect"]["kind"] == "changed",
        "selection effect missing"
    );
    range(&selected, 3, 1)?;
    let replay = refusal(&select(lab, &set, PLAIN, "B", None)?, "stale_observation")?;
    let ambiguous = refusal(
        &select(lab, &selected, PLAIN, "🙂", None)?,
        "ambiguous_text",
    )?;
    let emoji = success(&select(lab, &selected, PLAIN, "🙂", Some(("A", "B🙂C")))?)?;
    range(&emoji, 1, 2)?;
    unchanged_secure_background(&lab.app.read()?, UNICODE)?;
    lab.focus_kept()?;
    Ok(
        json!({"observation":obs,"setResult":set,"selectedB":selected,"selectedEmoji":emoji,"secureRefusal":secure,"ambiguousRefusal":ambiguous,"replayText":replay}),
    )
}
pub(super) fn insert_text(lab: &mut Lab) -> Result<Value> {
    let obs = lab.observe(300, 12)?;
    let insert = |lab: &mut Lab, source: &Value, target: &str, input: &str| {
        lab.tool("mcu_rust_insert_text", field_args(source, target, input)?)
    };
    let secure = refusal(&insert(lab, &obs, SECRET, "must-not-land")?, "secure_field")?;
    let mut args = field_args(&obs, PLAIN, "Keep")?;
    args["selection"] = json!("cursor_after");
    let selected = success(&lab.tool("mcu_rust_select_text", args)?)?;
    range(&selected, 4, 0)?;
    let first = success(&insert(lab, &selected, PLAIN, INSERT)?)?;
    ensure!(
        first["action"] == "AXInsertText"
            && first["effect"]["kind"] == "changed"
            && field(&first, PLAIN)?["value"] == FIRST,
        "incorrect first insertion"
    );
    range(&first, 8, 0)?;
    let replay = refusal(
        &insert(lab, &selected, PLAIN, "replay-must-not-land")?,
        "stale_observation",
    )?;
    let second = success(&insert(lab, &first, PLAIN, "!")?)?;
    ensure!(
        field(&second, PLAIN)?["value"] == SECOND,
        "incorrect second insertion"
    );
    range(&second, 9, 0)?;
    let state = lab.app.wait(
        5_000,
        |s| s["prefilled"] == SECOND,
        "fixture persisted both insertions",
    )?;
    unchanged_secure_background(&state, SECOND)?;
    lab.focus_kept()?;
    Ok(
        json!({"observation":obs,"selectionResult":selected,"firstInsert":first,"secondInsert":second,"secureRefusal":secure,"replayText":replay}),
    )
}
