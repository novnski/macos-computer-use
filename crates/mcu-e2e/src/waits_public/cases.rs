//! The wait cases. Every change is made by the fixture itself and read back from its event list.

use super::{
    Tally,
    fixture::{Fixture, now_ms},
};
use crate::{
    ax_fixture::{refusal, success, text},
    mcp::Mcp,
};
use anyhow::{Context, Result, ensure};
use serde_json::{Map, Value, json};
use std::{
    thread::sleep,
    time::{Duration, Instant},
};

const TOOL: &str = "mcu_rust_wait";
const STATUS: &str = "waits.status";
const READY: &str = "waits.ready";
/// The fixture applies each change this long after reading the command.
const CHANGE_DELAY_MS: u64 = 700;
const CANCELLED_ID: u32 = 900_001;
pub(super) const CANCEL_AFTER_MS: u64 = 700;
pub(super) const CANCELLED_BUDGET_MS: u64 = 20_000;

struct Reply {
    row: Value,
    client_ms: f64,
    returned_at: f64,
}

fn exists(identifier: &str) -> Value {
    json!({"kind":"element_exists","identifier":identifier})
}

fn absent(identifier: &str) -> Value {
    json!({"kind":"element_absent","identifier":identifier})
}

fn valued(identifier: &str, equals: &str) -> Value {
    json!({"kind":"element_value","identifier":identifier,"equals":equals})
}

fn arguments(fixture: &Fixture, condition: Value, budget_ms: u64) -> Value {
    json!({"app":fixture.pid.to_string(),"condition":condition,"timeout_ms":budget_ms})
}

fn call(peer: &mut Mcp, arguments: Value) -> Result<Reply> {
    let started = Instant::now();
    let row = peer.tool(TOOL, arguments)?;
    Ok(Reply {
        row,
        client_ms: started.elapsed().as_secs_f64() * 1000.0,
        returned_at: now_ms()?,
    })
}

fn wait(peer: &mut Mcp, fixture: &Fixture, condition: Value, budget_ms: u64) -> Result<Reply> {
    call(peer, arguments(fixture, condition, budget_ms))
}

fn result(row: &Value) -> Result<&Value> {
    row.get("result")
        .context("the wait was rejected by the protocol")
}

/// A met wait: a completed read, an observation, and the rows it matched on.
fn met(reply: &Reply, label: &str, tally: &mut Tally) -> Result<Value> {
    let data = success(result(&reply.row)?).with_context(|| label.to_owned())?;
    tally.answered += 1;
    ensure!(
        data["met"] == true && data["reason"] == "met",
        "{label}: the wait was not met ({})",
        data["reason"]
    );
    ensure!(
        data["checks"].as_u64().is_some_and(|checks| checks >= 1),
        "{label}: met without a completed read"
    );
    ensure!(
        data["observationId"]
            .as_str()
            .is_some_and(|id| !id.is_empty()),
        "{label}: met without an observation"
    );
    ensure!(data["elements"].is_array(), "{label}: met without rows");
    Ok(data)
}

/// A timeout: an ordinary reply that says so and carries no readback.
fn expired(reply: &Reply, label: &str, tally: &mut Tally) -> Result<Value> {
    let data = success(result(&reply.row)?).with_context(|| label.to_owned())?;
    tally.answered += 1;
    ensure!(
        data["met"] == false && data["reason"] == "timeout",
        "{label}: expected a timeout, got met {} with reason {}",
        data["met"],
        data["reason"]
    );
    ensure!(
        data.get("observationId").is_none_or(Value::is_null)
            && data.get("elements").is_none_or(Value::is_null),
        "{label}: a timeout returned a readback"
    );
    Ok(data)
}

fn matching<'a>(data: &'a Value, identifier: &str) -> Vec<&'a Value> {
    data["elements"].as_array().map_or_else(Vec::new, |rows| {
        rows.iter()
            .filter(|row| row["identifier"] == identifier)
            .collect()
    })
}

fn brief(data: &Value, reply: &Reply) -> Value {
    json!({
        "met":data["met"],
        "reason":data["reason"],
        "checks":data["checks"],
        "elapsedMs":data["elapsedMs"],
        "clientMs":reply.client_ms.round(),
        "rows":data["elements"].as_array().map(Vec::len),
    })
}

pub(super) fn invalid_inputs(
    peer: &mut Mcp,
    fixture: &Fixture,
    tally: &mut Tally,
) -> Result<Value> {
    // The engine's own refusal text; its code comes first in the reply.
    const BUDGET: &str = "wait requires an identifier (1-256 bytes) and timeout_ms (1-30000)";
    const SIZE: &str = "wait value exceeds 4096 bytes";
    let before = fixture.events()?;
    let (long, large) = ("w".repeat(257), "v".repeat(4097));
    let mut record = Map::new();
    for (name, condition, budget_ms, reason) in [
        ("zeroBudget", exists(STATUS), 0, BUDGET),
        ("overBudget", exists(STATUS), 30_001, BUDGET),
        ("emptyIdentifier", exists(""), 500, BUDGET),
        ("longIdentifier", exists(&long), 500, BUDGET),
        ("oversizedValue", valued(STATUS, &large), 500, SIZE),
    ] {
        let reply = wait(peer, fixture, condition, budget_ms)?;
        let refused = refusal(result(&reply.row)?, reason).with_context(|| name.to_owned())?;
        ensure!(
            refused.contains("invalid_step"),
            "{name}: refused without the invalid_step code"
        );
        tally.refused += 1;
        ensure!(
            reply.client_ms < 1_500.0,
            "{name}: refused only after {} ms",
            reply.client_ms.round()
        );
        record.insert(
            name.into(),
            json!({"refused":reason,"clientMs":reply.client_ms.round()}),
        );
    }
    // These never reach the wait: the tool's own input contract rejects them.
    let pid = fixture.pid.to_string();
    for (name, arguments) in [
        (
            "unknownKind",
            json!({"app":pid,"condition":{"kind":"element_enabled","identifier":"waits.proceed"},"timeout_ms":500}),
        ),
        (
            "unknownField",
            json!({"app":pid,"condition":exists(STATUS),"timeout_ms":500,"observe":true}),
        ),
        (
            "unknownConditionField",
            json!({"app":pid,"condition":{"kind":"element_exists","identifier":STATUS,"title":"Status"},"timeout_ms":500}),
        ),
    ] {
        let reply = call(peer, arguments)?;
        let rejected_as = if reply.row.get("error").is_some() {
            "protocol error"
        } else {
            let rejected = result(&reply.row)?;
            ensure!(rejected["isError"] == true, "{name}: the wait was accepted");
            ensure!(
                !text(rejected)?.contains("invalid_step"),
                "{name}: reached the wait instead of the input contract"
            );
            "error reply"
        };
        ensure!(
            reply.client_ms < 1_500.0,
            "{name}: rejected only after {} ms",
            reply.client_ms.round()
        );
        record.insert(
            name.into(),
            json!({"rejectedAs":rejected_as,"clientMs":reply.client_ms.round()}),
        );
    }
    ensure!(
        fixture.events()? == before,
        "a refused wait changed the fixture"
    );
    Ok(Value::Object(record))
}

pub(super) fn already_true(peer: &mut Mcp, fixture: &Fixture, tally: &mut Tally) -> Result<Value> {
    // The proceed button is in the window from launch and no case changes it.
    let reply = wait(peer, fixture, exists("waits.proceed"), 8_000)?;
    let data = met(&reply, "already true", tally)?;
    ensure!(
        data["elapsedMs"].as_u64().is_some_and(|ms| ms < 1_500),
        "an already-true wait took {} ms",
        data["elapsedMs"]
    );
    ensure!(
        matching(&data, "waits.proceed").len() == 1,
        "the awaited row was not returned exactly once"
    );
    Ok(brief(&data, &reply))
}

/// Runs one fixture change and the wait for it, and checks the answer against the fixture's
/// own time for the change: never more than 25 ms before it, and within 3 s after it.
fn after_change(
    peer: &mut Mcp,
    fixture: &mut Fixture,
    tally: &mut Tally,
    label: &str,
    command: &[&str],
    condition: Value,
) -> Result<(Value, Value)> {
    let before = now_ms()?;
    fixture.command(command, CHANGE_DELAY_MS)?;
    let reply = wait(peer, fixture, condition, 8_000)?;
    let data = met(&reply, label, tally)?;
    let changed_at = fixture.event(command[0], before)?;
    let latency = reply.returned_at - changed_at;
    ensure!(
        latency >= -25.0,
        "{label}: answered {} ms before the fixture change",
        (-latency).round()
    );
    ensure!(
        latency < 3_000.0,
        "{label}: answered {} ms after the fixture change",
        latency.round()
    );
    let record = json!({
        "wait":brief(&data, &reply),
        "changeDelayMs":CHANGE_DELAY_MS,
        "answeredAfterChangeMs":latency.round(),
    });
    Ok((data, record))
}

pub(super) fn appears(peer: &mut Mcp, fixture: &mut Fixture, tally: &mut Tally) -> Result<Value> {
    let first = wait(peer, fixture, absent(READY), 8_000)?;
    let none = met(&first, "button absent at the start", tally)?;
    ensure!(
        matching(&none, READY).is_empty(),
        "an absent element was returned"
    );
    let (data, record) = after_change(
        peer,
        fixture,
        tally,
        "element appears",
        &["add_button"],
        exists(READY),
    )?;
    ensure!(
        matching(&data, READY).len() == 1,
        "the added button was not returned exactly once"
    );
    Ok(json!({"absentBefore":brief(&none, &first),"appeared":record}))
}

pub(super) fn value_changes(
    peer: &mut Mcp,
    fixture: &mut Fixture,
    tally: &mut Tally,
) -> Result<Value> {
    const CHANGED: &str = "Status: changed";
    let (data, record) = after_change(
        peer,
        fixture,
        tally,
        "value changes",
        &["set_label", CHANGED],
        valued(STATUS, CHANGED),
    )?;
    let rows = matching(&data, STATUS);
    ensure!(
        rows.len() == 1,
        "the status row was not returned exactly once"
    );
    // The public row may cap or omit the value. When it carries one, it is the awaited one.
    let returned = rows[0]["value"].as_str();
    ensure!(
        returned.is_none_or(|value| value == CHANGED),
        "the status row carried another value"
    );
    let state = fixture.read()?;
    let recorded = state["events"].as_array().and_then(|events| {
        events
            .iter()
            .rev()
            .find(|event| event["name"] == "set_label")
    });
    ensure!(
        recorded.is_some_and(|event| event["value"] == CHANGED),
        "the fixture did not record the awaited value"
    );
    // Exact value only: neither a prefix of the new value nor the earlier value matches now.
    let prefix = wait(peer, fixture, valued(STATUS, "Status: chan"), 600)?;
    let prefix_data = expired(&prefix, "value prefix", tally)?;
    let earlier = wait(peer, fixture, valued(STATUS, "Status: idle"), 600)?;
    let earlier_data = expired(&earlier, "earlier value", tally)?;
    Ok(json!({
        "changed":record,
        "valueInReturnedRow":returned.is_some(),
        "prefixTimedOut":brief(&prefix_data, &prefix),
        "earlierValueTimedOut":brief(&earlier_data, &earlier),
    }))
}

pub(super) fn disappears(
    peer: &mut Mcp,
    fixture: &mut Fixture,
    tally: &mut Tally,
) -> Result<Value> {
    let (data, record) = after_change(
        peer,
        fixture,
        tally,
        "element disappears",
        &["remove_button"],
        absent(READY),
    )?;
    ensure!(
        matching(&data, READY).is_empty(),
        "the removed button was returned"
    );
    let again = wait(peer, fixture, exists(READY), 600)?;
    let gone = expired(&again, "removed button", tally)?;
    Ok(json!({"disappeared":record,"existsTimedOut":brief(&gone, &again)}))
}

pub(super) fn timeout(peer: &mut Mcp, fixture: &Fixture, tally: &mut Tally) -> Result<Value> {
    let reply = wait(peer, fixture, exists("waits.never-shown"), 800)?;
    let data = expired(&reply, "explicit timeout", tally)?;
    ensure!(
        reply.client_ms >= 780.0 && reply.client_ms < 3_000.0,
        "an 800 ms budget returned after {} ms",
        reply.client_ms.round()
    );
    Ok(json!({"budgetMs":800,"wait":brief(&data, &reply)}))
}

/// Cancels a wait that cannot be met. Its reply is suppressed by the server, so the proof is
/// the next reply on the connection (here) and the wait's finished span (after the server exits).
pub(super) fn cancellation(peer: &mut Mcp, fixture: &Fixture, tally: &mut Tally) -> Result<Value> {
    let before = fixture.events()?;
    let never = arguments(fixture, exists("waits.cancel-probe"), CANCELLED_BUDGET_MS);
    peer.send(json!({"jsonrpc":"2.0","id":CANCELLED_ID,"method":"tools/call","params":{"name":TOOL,"arguments":never}}))?;
    sleep(Duration::from_millis(CANCEL_AFTER_MS));
    let cancelled = Instant::now();
    peer.send(json!({"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":CANCELLED_ID,"reason":"waits-public cancellation"}}))?;
    // The shared client fails on any reply that is not for this request.
    let next = wait(peer, fixture, exists(STATUS), 8_000)
        .context("after the cancellation, or a reply to the cancelled request")?;
    let data = met(&next, "wait after the cancellation", tally)?;
    let answered_ms = cancelled.elapsed().as_secs_f64() * 1000.0;
    ensure!(
        answered_ms < 7_000.0,
        "the server answered {} ms after the cancellation",
        answered_ms.round()
    );
    ensure!(
        fixture.events()? == before,
        "the cancelled wait changed the fixture"
    );
    Ok(json!({
        "budgetMs":CANCELLED_BUDGET_MS,
        "cancelledAfterMs":CANCEL_AFTER_MS,
        "nextWaitAnsweredAfterMs":answered_ms.round(),
        "nextWait":brief(&data, &next),
    }))
}
