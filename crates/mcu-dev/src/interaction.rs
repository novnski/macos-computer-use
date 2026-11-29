//! One fixture, one public click per trial. A failed or uncertain action is never retried.
use anyhow::{Context, Result, ensure};
use mcu_e2e::mcp::{Mcp, tool_payload};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    env, fs,
    path::Path,
    process::Command,
    time::{Duration, Instant},
};

const WARM_TRIALS: usize = 20;
const FIXTURE_ID: &str = "dev.novnski.macos-computer-use.fixture.rust-workflows";

#[derive(Deserialize)]
struct State {
    pid: u32,
    count: u64,
    active: bool,
}

fn state(path: &Path) -> Result<State> {
    Ok(serde_json::from_slice(&fs::read(path)?)?)
}

fn millis(since: Instant) -> f64 {
    since.elapsed().as_secs_f64() * 1000.0
}

fn front() -> Result<Vec<u8>> {
    let output = Command::new("/usr/bin/lsappinfo").arg("front").output()?;
    ensure!(
        output.status.success() && output.stdout.starts_with(b"ASN:"),
        "cannot identify foreground app"
    );
    Ok(output.stdout)
}

fn call(peer: &mut Mcp, name: &str, args: Value) -> Result<Value> {
    let reply = peer.tool(name, args)?;
    ensure!(
        reply.get("error").is_none()
            && reply.pointer("/result/isError") != Some(&Value::Bool(true)),
        "{name} failed: {reply}"
    );
    let payload = tool_payload(&reply)?;
    let data = payload
        .get("data")
        .with_context(|| format!("{name}: missing native data"))?;
    Ok(data.clone())
}

fn observe(peer: &mut Mcp, pid: u32) -> Result<Value> {
    let view = call(
        peer,
        "macos_observe",
        json!({"app":pid.to_string(),"format":"json"}),
    )?;
    ensure!(
        view["app"]["pid"] == pid && view["app"]["bundleId"] == FIXTURE_ID,
        "unexpected observed target: {}",
        view["app"]
    );
    Ok(view)
}

fn button(view: &Value) -> Result<&str> {
    let mut matches = view["elements"]
        .as_array()
        .context("missing AX elements")?
        .iter()
        .filter(|e| e["role"] == "AXButton" && e["title"] == "Increment");
    let id = matches
        .next()
        .and_then(|row| row["elementId"].as_str())
        .context("missing Increment button")?;
    ensure!(matches.next().is_none(), "ambiguous Increment button");
    Ok(id)
}

fn has_count(view: &Value, count: u64) -> bool {
    let label = format!("Count: {count}");
    let quoted = format!("\"{label}\"");
    view["elements"].as_array().is_some_and(|rows| {
        rows.iter().any(|row| {
            if let Some(line) = row.as_str() {
                return line.contains("AXStaticText") && line.contains(&quoted);
            }
            row["role"] == "AXStaticText"
                && ["value", "title", "text"]
                    .iter()
                    .any(|k| row[*k].as_str() == Some(&label))
        })
    })
}

fn trial(peer: &mut Mcp, path: &Path, pid: u32, before: u64, focus: &[u8]) -> Result<Value> {
    let expected = before + 1;
    let start = Instant::now();
    let view = observe(peer, pid)?;
    ensure!(
        has_count(&view, before),
        "initial observation did not show fixture count {before}"
    );
    let observation = view["observationId"]
        .as_str()
        .context("no observation authority")?;
    let id = button(&view)?;
    let observe_ms = millis(start);
    let action_start = Instant::now();
    let action = call(
        peer,
        "macos_click",
        json!({"observationId":observation,"elementId":id}),
    )?;
    let click_ms = millis(action_start);
    ensure!(
        action["dispatched"] == true,
        "click did not confirm dispatch: {action}"
    );
    let usable = action["observationId"]
        .as_str()
        .is_some_and(|next| !next.is_empty() && next != observation)
        && action["requiresObservation"] != true
        && has_count(&action, expected);
    if !usable {
        let after = observe(peer, pid)?;
        ensure!(
            has_count(&after, expected),
            "follow-up observation did not confirm count {expected}"
        );
    }
    let visible_ms = millis(start);
    let deadline = Instant::now() + Duration::from_secs(2);
    loop {
        let actual = state(path)?;
        ensure!(
            actual.pid == pid && !actual.active && actual.count <= expected,
            "fixture identity, foreground or count changed unexpectedly"
        );
        if actual.count == expected {
            break;
        }
        ensure!(
            Instant::now() < deadline,
            "fixture never confirmed count {expected}"
        );
        std::thread::sleep(Duration::from_millis(10));
    }
    let verified_ms = millis(start);
    ensure!(
        front()? == focus,
        "foreground changed during the interaction"
    );
    Ok(
        json!({"before":before,"after":expected,"observeMs":observe_ms,"clickMs":click_ms,"clientReadbackMs":visible_ms,
        "nativeActionMs":action["elapsedMs"].as_f64().context("missing native action duration")?,
        "verifiedMs":verified_ms,"extraObservations":usize::from(!usable)}),
    )
}

// This private owner handles one sequential click per trial. Join its buffered trace only after
// the measured trials, so trace reads and flushing cannot inflate the next sample.
fn attach_owner_timings(samples: &mut [Value]) -> Result<()> {
    let path = env::var_os("MACOS_COMPUTER_USE_TRACE_FILE").context("owner trace required")?;
    let deadline = Instant::now() + Duration::from_secs(2);
    loop {
        let bytes = fs::read(&path)?;
        let mut marks = Vec::new();
        for line in bytes.split_inclusive(|byte| *byte == b'\n') {
            if !line.ends_with(b"\n") {
                break; // The owner can still be flushing the tail.
            }
            let event: Value = serde_json::from_slice(line)?;
            if event["component"] == "mcu-app"
                && (event["event"] == "successor_reads"
                    || event["fields"]["operation"] == "engine.compatibility_action")
            {
                marks.push(event);
            }
        }
        let completed = marks
            .iter()
            .filter(|event| event["event"] == "span_end")
            .count();
        if completed < samples.len() && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(25));
            continue;
        }
        ensure!(
            completed == samples.len(),
            "incomplete or ambiguous click trace"
        );
        let spans = marks.split_inclusive(|event| event["event"] == "span_end");
        for (sample, span) in samples.iter_mut().zip(spans) {
            let [start, polling @ .., end] = span else {
                anyhow::bail!("incomplete owner span")
            };
            ensure!(
                start["event"] == "span_start"
                    && end["event"] == "span_end"
                    && end["fields"]["outcome"] == "success"
                    && start["spanId"].is_string()
                    && start["spanId"] == end["spanId"]
                    && start["processInstanceId"].is_string()
                    && start["processInstanceId"] == end["processInstanceId"],
                "ambiguous owner action"
            );
            let mut poll_ms = 0;
            let mut reads = 0;
            for event in polling {
                ensure!(
                    event["event"] == "successor_reads"
                        && event["processInstanceId"] == start["processInstanceId"],
                    "ambiguous successor timing"
                );
                poll_ms += event["fields"]["elapsedMs"]
                    .as_u64()
                    .context("missing successor duration")?;
                reads += event["fields"]["reads"]
                    .as_u64()
                    .context("missing successor reads")?;
            }
            sample["traceId"] = json!(end["traceId"].as_str().context("missing trace ID")?);
            sample["engineActionMs"] = json!(
                end["fields"]["durationMs"]
                    .as_f64()
                    .context("missing engine duration")?
            );
            sample["inputWaitMs"] = json!(
                end["fields"]["inputWaitMs"]
                    .as_u64()
                    .context("missing input acquisition duration")?
            );
            sample["successorPollMs"] = json!((!polling.is_empty()).then_some(poll_ms));
            sample["successorReads"] = json!((!polling.is_empty()).then_some(reads));
        }
        return Ok(());
    }
}

fn measure(path: &Path, report: &mut Value) -> Result<()> {
    let fixture = state(path)?;
    ensure!(
        !fixture.active && fixture.pid > 1,
        "expected a background fixture"
    );
    let focus = front()?;
    let app = fs::canonicalize(
        env::var_os("MACOS_COMPUTER_USE_APP_PATH").context("explicit candidate required")?,
    )?;
    let macos = app.join("Contents/MacOS");
    let manifest: Value = serde_json::from_slice(&fs::read(
        app.join("Contents/Resources/rust-build-manifest.json"),
    )?)?;
    let installed = env::home_dir()
        .map(|home| home.join("Applications/macOS Computer Use Worker.app"))
        .and_then(|p| p.canonicalize().ok());
    report["app"] = json!({"path":app,"installedBundle":installed.as_ref()==Some(&app),"buildId":manifest["buildId"],
        "source":manifest["source"],"serverSha256":crate::provenance::sha256(&fs::read(macos.join("mcu-server"))?)});
    ensure!(
        env::var_os("MACOS_COMPUTER_USE_ENGINE_SOCKET").is_some()
            && env::var("MACOS_COMPUTER_USE_PRIVATE_ENGINE").as_deref() == Ok("1"),
        "expected the owned fixture engine socket"
    );
    let start = Instant::now();
    let mut peer = Mcp::spawn(
        Command::new(macos.join("mcu"))
            .args(["mcp", "--no-launch"])
            .env("MACOS_COMPUTER_USE_WORKER_APP", &app)
            .env("MACOS_COMPUTER_USE_MIGRATION_PROBE", "0")
            .env("MACOS_COMPUTER_USE_TOOL_PROFILE", "core")
            .env("MACOS_COMPUTER_USE_STRUCTURED_CONTENT", "on"),
    )?;
    let init=peer.request("initialize",json!({"protocolVersion":"2025-11-25","clientInfo":{"name":"interaction-loop","version":"1"},"capabilities":{}}))?;
    ensure!(
        init.pointer("/result/serverInfo/name") == Some(&json!("macos-computer-use")),
        "MCP handshake failed: {init}"
    );
    peer.send(json!({"jsonrpc":"2.0","method":"notifications/initialized"}))?;
    report["cliHandshakeMs"] = json!(millis(start));
    let mut warm = Vec::with_capacity(WARM_TRIALS);
    for i in 0..=WARM_TRIALS {
        report["currentTrial"] = json!(i);
        let sample = trial(
            &mut peer,
            path,
            fixture.pid,
            fixture.count + i as u64,
            &focus,
        )?;
        if i > 0 {
            warm.push(sample["verifiedMs"].as_f64().context("missing duration")?);
        }
        report["samples"].as_array_mut().unwrap().push(sample);
    }
    peer.close()?;
    let final_state = state(path)?;
    ensure!(
        final_state.pid == fixture.pid
            && final_state.count == fixture.count + (WARM_TRIALS + 1) as u64
            && !final_state.active
            && front()? == focus,
        "final fixture or foreground mismatch"
    );
    attach_owner_timings(
        report["samples"]
            .as_array_mut()
            .context("missing trial samples")?,
    )?;
    warm.sort_by(f64::total_cmp);
    let samples = report["samples"].as_array().unwrap();
    report["summary"] = json!({"firstVerifiedMs":samples[0]["verifiedMs"],"warmSamples":warm.len(),
        "warmP50Ms":warm[warm.len().div_ceil(2)-1],"warmP95Ms":warm[(95*warm.len()).div_ceil(100)-1],
        "warmExtraObservations":samples[1..].iter().filter(|s|s["extraObservations"]==1).count()});
    Ok(())
}

pub fn run(path: &Path, evidence: &Path) -> Result<()> {
    ensure!(
        env::var("MACOS_COMPUTER_USE_E2E_VM").as_deref() == Ok("1")
            && Command::new("/usr/sbin/sysctl")
                .args(["-n", "kern.hv_vmm_present"])
                .output()?
                .stdout
                .trim_ascii()
                == b"1",
        "measure-interaction is guest-only"
    );
    let dir = evidence.parent().context("missing evidence directory")?;
    fs::create_dir_all(dir)?;
    let mut report =
        json!({"version":1,"route":"mcu mcp / app-owned socket","samples":[],"maxUsd":0});
    let result = measure(path, &mut report);
    report["outcome"] = json!(if result.is_ok() { "passed" } else { "failed" });
    if let Err(error) = &result {
        report["failure"] = json!(format!("{error:#}"));
    }
    let tmp = tempfile::NamedTempFile::new_in(dir)?;
    serde_json::to_writer_pretty(tmp.as_file(), &report)?;
    tmp.persist(evidence)?;
    result
}
