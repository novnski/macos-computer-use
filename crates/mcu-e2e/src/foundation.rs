//! Native equivalent of the frozen rust-foundation MCP, schema and trace assertions.
use crate::mcp::Mcp;
use anyhow::{Context, Result, ensure};
use regex::Regex;
use serde_json::{Value, json};
use std::{
    collections::BTreeSet,
    env, fs,
    io::Write,
    os::unix::fs::DirBuilderExt,
    path::{Path, PathBuf},
    process::Command,
    time::{SystemTime, UNIX_EPOCH},
};

const CLIENT: &str = "rust-foundation-e2e";
const TOOLS: [&str; 26] = [
    "mcu_migration_status",
    "mcu_rust_ax_action",
    "mcu_rust_batch",
    "mcu_rust_blockers",
    "mcu_rust_click",
    "mcu_rust_display_screenshot",
    "mcu_rust_drag",
    "mcu_rust_insert_text",
    "mcu_rust_menu",
    "mcu_rust_move",
    "mcu_rust_observe",
    "mcu_rust_operator_status",
    "mcu_rust_permissions",
    "mcu_rust_press",
    "mcu_rust_press_key",
    "mcu_rust_recording_start",
    "mcu_rust_recording_status",
    "mcu_rust_recording_stop",
    "mcu_rust_screenshot",
    "mcu_rust_scroll",
    "mcu_rust_select_text",
    "mcu_rust_set_value",
    "mcu_rust_turn_ended",
    "mcu_rust_type_text",
    "mcu_rust_wait",
    "mcu_rust_workflow",
];

fn accepts_boolean(schema: &Value) -> bool {
    schema["type"] == "boolean"
        || schema["type"]
            .as_array()
            .is_some_and(|types| types.contains(&json!("boolean")))
        || ["anyOf", "oneOf"].iter().any(|key| {
            schema[*key]
                .as_array()
                .is_some_and(|nodes| nodes.iter().any(accepts_boolean))
        })
}

fn result(reply: &Value) -> Result<&Value> {
    ensure!(
        reply["jsonrpc"] == "2.0" && reply.get("error").is_none(),
        "MCP request failed: {reply}"
    );
    reply
        .get("result")
        .filter(|v| v.is_object())
        .context("missing MCP result")
}

fn text(result: &Value) -> Result<&str> {
    result["content"]
        .as_array()
        .and_then(|items| items.iter().find(|v| v["type"] == "text"))
        .and_then(|v| v["text"].as_str())
        .context("missing text content")
}

fn catalog_contract(rows: &[Value]) -> Result<Vec<&str>> {
    let names = rows
        .iter()
        .map(|t| {
            ensure!(
                t["inputSchema"]["type"] == "object",
                "invalid tool input schema"
            );
            t["name"].as_str().context("missing tool name")
        })
        .collect::<Result<Vec<_>>>()?;
    ensure!(names == TOOLS, "migration catalog changed: {names:?}");
    let tool = |name: &str| {
        rows.iter()
            .find(|t| t["name"] == name)
            .context("missing contract tool")
    };
    let permissions = tool("mcu_rust_permissions")?;
    ensure!(
        permissions["annotations"]["readOnlyHint"] == true
            && permissions["inputSchema"]["additionalProperties"] == false,
        "permissions contract changed"
    );
    let typed = tool("mcu_rust_type_text")?;
    let schema = &typed["inputSchema"];
    let mut required = schema["required"]
        .as_array()
        .context("required fields")?
        .clone();
    required.sort_by(|a, b| a.as_str().cmp(&b.as_str()));
    ensure!(
        required == [json!("observation_id"), json!("text")],
        "typed-text required fields changed"
    );
    let keys: BTreeSet<_> = schema["properties"]
        .as_object()
        .context("typed-text properties")?
        .keys()
        .map(String::as_str)
        .collect();
    ensure!(
        keys == BTreeSet::from([
            "disable_substitutions",
            "expected_element_id",
            "foreground",
            "mode",
            "observation_id",
            "overwrite",
            "text",
            "text_route"
        ]),
        "typed-text properties changed"
    );
    let description = typed["description"]
        .as_str()
        .context("missing typed-text description")?;
    for pattern in [
        "Secure fields refuse",
        "verified=true",
        "never(?: be)? replay",
        "text_route=auto.*keys",
        "foreground=lease",
    ] {
        ensure!(
            Regex::new(pattern)?.is_match(description),
            "typed-text description missing {pattern}"
        );
    }
    let wire = schema.to_string();
    ensure!(
        wire.contains("\"keys\"")
            && wire.contains("\"lease\"")
            && accepts_boolean(&schema["properties"]["disable_substitutions"]),
        "typed-text options changed"
    );
    Ok(names)
}

fn exercise(binary: &Path, trace_file: &Path) -> Result<Value> {
    let mut command = Command::new(binary);
    command
        .env("MACOS_COMPUTER_USE_MIGRATION_PROBE", "1")
        .env("MACOS_COMPUTER_USE_RUST_CONNECTED_SERVER", "0")
        .env("MACOS_COMPUTER_USE_TRACE_FILE", trace_file)
        .env("MACOS_COMPUTER_USE_LOG_STDERR", "0")
        .env("MACOS_COMPUTER_USE_RUN_ID", CLIENT)
        .env("MACOS_COMPUTER_USE_SUITE", "rust-foundation")
        .env("MACOS_COMPUTER_USE_TASK_ID", "mcp-conformance")
        .env("MACOS_COMPUTER_USE_EPISODE_ID", "single");
    let mut peer = Mcp::spawn(&mut command)?;
    peer.set_request_timeout(std::time::Duration::from_secs(60))?;
    let hello = peer.request("initialize",json!({"protocolVersion":"2025-11-25","clientInfo":{"name":CLIENT,"version":"1"},"capabilities":{}}))?;
    let init = result(&hello)?;
    ensure!(
        matches!(
            init["protocolVersion"].as_str(),
            Some("2025-11-25" | "2025-06-18" | "2025-03-26" | "2024-11-05" | "2024-10-07")
        ) && init["serverInfo"]["name"].is_string()
            && init["serverInfo"]["version"].is_string()
            && init["capabilities"]["tools"].is_object(),
        "invalid MCP initialization"
    );
    peer.send(json!({"jsonrpc":"2.0","method":"notifications/initialized"}))?;
    let listed = peer.list_tools(TOOLS.len())?;
    let names = catalog_contract(&listed)?;

    const MISSING: &str = "00000000-0000-4000-8000-000000000000";
    let stale = peer.tool(
        "mcu_rust_type_text",
        json!({"observation_id":MISSING,"text":"x","disable_substitutions":true}),
    )?;
    let stale = result(&stale)?;
    ensure!(
        stale["isError"] == true && text(stale)?.contains("stale_observation"),
        "missing observation did not refuse typing"
    );
    let unknown = peer.tool(
        "mcu_rust_type_text",
        json!({"observation_id":MISSING,"text":"x","unknown_substitution_policy":true}),
    )?;
    let diagnostic = if let Some(error) = unknown.get("error") {
        error["message"]
            .as_str()
            .context("missing RPC error message")?
    } else {
        let rejected = result(&unknown)?;
        ensure!(rejected["isError"] == true, "unknown option accepted");
        text(rejected)?
    };
    ensure!(
        !diagnostic.contains("stale_observation")
            && Regex::new("(?i)unknown field|invalid.*param|invalid.*input")?.is_match(diagnostic),
        "unknown option did not fail validation: {diagnostic}"
    );

    let status = peer.tool("mcu_migration_status", json!({}))?;
    let status = result(&status)?;
    let payload: Value = serde_json::from_str(text(status)?)?;
    ensure!(
        payload
            == json!({"runtime":"rust","phase":"native_read_path","productionReady":false,"legacyFallbacks":0,"telemetrySchema":2}),
        "migration status changed"
    );
    peer.close()?;
    let raw = fs::read_to_string(trace_file)?;
    let events: Vec<Value> = raw
        .trim()
        .lines()
        .map(serde_json::from_str)
        .collect::<std::result::Result<_, _>>()?;
    ensure!(
        events.iter().any(|e| e["event"] == "server_start"),
        "missing startup trace"
    );
    ensure!(
        events.iter().any(|e| e["event"] == "span_end"
            && e["fields"]["operation"] == "mcp.migration_status"
            && e["fields"]["outcome"] == "success"),
        "missing migration-status span"
    );
    ensure!(
        events
            .iter()
            .all(|e| e.get("runId").is_none() || e["runId"] == CLIENT),
        "unexpected trace label"
    );
    Ok(
        json!({"outcome":"passed","binary":binary,"tools":names,"result":status,"traceEvents":events.len(),"traceFile":trace_file}),
    )
}

pub fn run(root: &Path) -> Result<()> {
    ensure!(
        env::var("MACOS_COMPUTER_USE_E2E_VM").as_deref() == Ok("1"),
        "rust-foundation requires the test VM"
    );
    let hv = Command::new("/usr/sbin/sysctl")
        .args(["-n", "kern.hv_vmm_present"])
        .output()?;
    ensure!(
        hv.status.success() && hv.stdout.trim_ascii() == b"1",
        "rust-foundation requires the test VM"
    );
    let artifacts = root.join("artifacts");
    fs::create_dir_all(&artifacts)?;
    let ms = SystemTime::now().duration_since(UNIX_EPOCH)?.as_millis();
    let dir = tempfile::Builder::new()
        .prefix(&format!("rust-foundation-{ms}-"))
        .tempdir_in(&artifacts)?
        .keep();
    let private = dir.join("private");
    fs::DirBuilder::new().mode(0o700).create(&private)?;
    let trace = private.join("trace.jsonl");
    let binary = env::var_os("MACOS_COMPUTER_USE_RUST_SERVER")
        .map(PathBuf::from)
        .unwrap_or_else(|| root.join("dist/mcu-server"));
    let outcome = exercise(&binary, &trace);
    let receipt = match &outcome {
        Ok(v) => v.clone(),
        Err(e) => {
            json!({"outcome":"failed","error":format!("{e:#}"),"binary":binary,"traceFile":trace})
        }
    };
    let mut file = tempfile::NamedTempFile::new_in(&dir)?;
    serde_json::to_writer_pretty(file.as_file_mut(), &receipt)?;
    file.write_all(b"\n")?;
    file.persist(dir.join("result.json"))?;
    outcome?;
    println!("rust foundation passed: {}", dir.display());
    Ok(())
}
