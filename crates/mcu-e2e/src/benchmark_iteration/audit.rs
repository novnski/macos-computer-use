//! Adversarial scenarios: evidence against passed rows, imported plans, issue drafts, checkpoint
//! agreement, incomplete UTF-8, output collisions, baseline pairs and unreachable rows.
use super::{Suite, items, lines, oracle, refs, same, task_key, text, with, without};
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::{collections::BTreeSet, fs, os::unix::fs::symlink, path::Path};

/// One analyzed full round and the files it used.
struct Round {
    args: Vec<String>,
    analysis: String,
    result: Value,
    plan_path: String,
    report: String,
    state: String,
}

fn trace(rows: &[Value], index: usize, patch: Value) -> Result<Value> {
    let task = text(&rows[index]["task"])?;
    Ok(with(
        &json!({
            "family": rows[index]["family"],
            "task": task,
            "requestId": format!("audit-request-{index}"),
            "layer": "infrastructure",
            "phase": "execute",
            "code": "process_lost",
            "status": "error",
            "terminal": true,
            "artifact": format!("episodes/{task}/trace.jsonl:1"),
        }),
        patch,
    ))
}

fn round(
    suite: &Suite,
    name: &str,
    latency: u64,
    traces: &[Value],
    results: &[Value],
    history: &[String],
    previous: Option<&str>,
) -> Result<Round> {
    let input = suite.path(&format!("{name}-request.json"));
    let plan_path = suite.path(&format!("{name}-plan.json"));
    let report = suite.path(&format!("{name}-report.json"));
    let state = suite.path(&format!("{name}-state.json"));
    let folder = suite.path(name);
    let trace_path = suite.path(&format!("{name}-traces.jsonl"));
    let mut protocol = suite.request["protocol"].clone();
    protocol["delayScale"] = json!(1);
    suite.json(
        &input,
        &with(
            &suite.request,
            json!({"round": name, "mode": "full", "protocol": protocol}),
        ),
    )?;
    let mut plan_args = vec!["plan", "--input", &input, "--out", &plan_path];
    if let Some(previous) = previous {
        plan_args.extend(["--previous", previous]);
    }
    suite.ok(&plan_args)?;
    let plan = suite.read(&plan_path)?;
    suite.json(
        &report,
        &json!({
            "round": name,
            "modes": ["full"],
            "planDigest": plan["digest"],
            "iterationLatencyMs": latency,
            "results": results,
        }),
    )?;
    fs::write(&trace_path, lines(traces)?)?;
    let mut args: Vec<String> = [
        "analyze",
        "--plan",
        &plan_path,
        "--report",
        &report,
        "--traces",
        &trace_path,
        "--state",
        &state,
        "--out",
        &folder,
    ]
    .iter()
    .map(|part| (*part).to_owned())
    .collect();
    for file in history {
        args.extend(["--history".to_owned(), file.clone()]);
    }
    suite.ok(&refs(&args))?;
    let analysis = format!("{folder}/analysis.json");
    let result = suite.read(&analysis)?;
    Ok(Round {
        args,
        analysis,
        result,
        plan_path,
        report,
        state,
    })
}

/// `/(?<!\\)<img\b/`: an `<img` tag that no backslash escapes.
fn has_live_image_tag(text: &str) -> bool {
    text.match_indices("<img").any(|(at, tag)| {
        let escaped = text[..at].ends_with('\\');
        let next = text[at + tag.len()..].chars().next();
        let word_ends = next.is_none_or(|c| !(c.is_ascii_alphanumeric() || c == '_'));
        !escaped && word_ends
    })
}

fn events(suite: &Suite, round: &Round, log: &str) -> Result<()> {
    suite.ok(&[
        "events",
        "--plan",
        &round.plan_path,
        "--state",
        &round.state,
        "--log",
        log,
    ])
}

/// An analysis whose output and state paths collide is refused before anything is published.
fn refused_before_publication(suite: &Suite, round: &Round, out: &str, state: &str) -> Result<()> {
    suite.refused(&[
        "analyze",
        "--plan",
        &round.plan_path,
        "--report",
        &round.report,
        "--state",
        state,
        "--out",
        out,
    ])?;
    same!(Path::new(out).join("manifest.json").exists(), false);
    Ok(())
}

pub(crate) fn verify(suite: &mut Suite) -> Result<()> {
    let (request, rows) = (suite.request.clone(), suite.rows.clone());
    let count = rows.len();
    let keys: Vec<Value> = rows
        .iter()
        .map(|row| task_key(row).map(Value::String))
        .collect::<Result<_>>()?;

    let passed = round(
        suite,
        "audit-passed-terminal",
        1000,
        &[trace(&rows, 0, json!({}))?],
        &rows,
        &[],
        None,
    )?;
    same!(passed.result["scores"][0]["passed"], count);
    same!(passed.result["scores"][0]["invalid"], 1);
    same!(passed.result["scores"][0]["validPassed"], count - 1);
    same!(
        items(&passed.result["validTasks"])?.contains(&keys[0]),
        false
    );
    same!(
        passed.result["stop"]["recommendation"],
        "stop_for_infrastructure"
    );
    let dropped = trace(
        &rows,
        0,
        json!({"layer": "runner", "phase": "trace_ingestion", "code": "trace_events_dropped", "terminal": false}),
    )?;
    let diagnostic = round(suite, "audit-ingestion", 1000, &[dropped], &rows, &[], None)?;
    same!(
        diagnostic.result["stop"]["recommendation"],
        "stop_for_infrastructure"
    );
    same!(items(&diagnostic.result["traceAlerts"])?.len(), 1);
    same!(diagnostic.result["scores"][0]["invalid"], 0);
    same!(items(&diagnostic.result["triage"])?.len(), 0);
    suite.check(
        "terminal evidence excludes passed rows; ingestion loss requests noncausal attention",
    );

    let imported_plan = suite.path("audit-imported-plan.json");
    let smoke_input = suite.path("audit-imported-request.json");
    suite.json(
        &smoke_input,
        &with(&request, json!({"round": "audit-imported-plan"})),
    )?;
    suite.ok(&["plan", "--input", &smoke_input, "--out", &imported_plan])?;
    let saved_plan = suite.read(&imported_plan)?;
    let saved_body = without(&saved_plan, "digest");
    let automatic: Vec<Value> = items(&saved_plan["commands"])?
        .iter()
        .map(|command| with(command, json!({"execution": "automatic"})))
        .collect();
    for patch in [
        json!({"tasks": keys, "targetTasks": keys[..4], "canaryTasks": keys[4..]}),
        json!({"canaryTasks": saved_plan["targetTasks"]}),
        json!({"commands": automatic}),
    ] {
        // A plan somebody edited and then gave a valid digest: the suite computes that digest.
        let body = with(&saved_body, patch);
        let invalid_plan = suite.path("audit-invalid-imported-plan.json");
        suite.json(
            &invalid_plan,
            &with(&body, json!({"digest": oracle::digest(&body)?})),
        )?;
        suite.refused(&["commands", "--plan", &invalid_plan])?;
    }
    suite.check("imported plans enforce canary caps, disjoint selection and manual-only commands");

    let failures: Vec<Value> = rows
        .iter()
        .enumerate()
        .map(|(index, row)| {
            if index < 2 {
                with(row, json!({"outcome": "wrong_result", "score": 0, "errors": {"sk-proj-PRIVATE_METADATA_SENTINEL": 1}}))
            } else {
                row.clone()
            }
        })
        .collect();
    let grouped = round(
        suite,
        "audit-issue-tuples",
        1000,
        &[
            trace(
                &rows,
                0,
                json!({"layer": "product", "phase": "a/b", "code": "c"}),
            )?,
            trace(
                &rows,
                1,
                json!({
                    "layer": "product",
                    "phase": "a",
                    "code": "b/c",
                    "expected": "![REMOTE_IMAGE](https://example.invalid/image.png) <img src=\"https://example.invalid/html.png\">",
                }),
            )?,
        ],
        &failures,
        &[],
        None,
    )?;
    let issues = items(&grouped.result["issues"])?;
    same!(issues.len(), 2);
    let ids: BTreeSet<String> = issues.iter().map(|issue| issue["id"].to_string()).collect();
    same!(ids.len(), 2);
    ensure!(
        issues.iter().all(|issue| issue["status"] == "UNSENT"),
        "an issue is not UNSENT"
    );
    let rendered = fs::read_to_string(suite.path("audit-issue-tuples/issues.md"))?;
    same!(rendered.contains("![REMOTE_IMAGE]"), false);
    same!(has_live_image_tag(&rendered), false);
    for name in ["analysis.json", "issues.json", "issues.md", "dashboard.md"] {
        let content = fs::read_to_string(suite.path(&format!("audit-issue-tuples/{name}")))?;
        ensure!(
            !content.contains("PRIVATE_METADATA_SENTINEL"),
            "{name} holds a legacy error label"
        );
    }
    suite.check("UNSENT issue grouping uses distinct tuples, omits legacy error labels and escapes active Markdown");

    let original_state = suite.read(&passed.state)?;
    let status = [
        "status",
        "--plan",
        &passed.plan_path,
        "--state",
        &passed.state,
    ];
    for patch in [
        json!({"completedTasks": items(&original_state["completedTasks"])?[1..]}),
        json!({"status": "planned"}),
        json!({"attention": false}),
    ] {
        suite.json(&passed.state, &with(&original_state, patch))?;
        suite.refused(&status)?;
    }
    suite.json(&passed.state, &original_state)?;
    let watcher = suite.path("audit-watch.log");
    fs::write(&watcher, "EVENT problem: inspect\n")?;
    events(suite, &passed, &watcher)?;
    let watched = suite.read(&passed.state)?;
    suite.json(&passed.state, &with(&watched, json!({"events": [{}]})))?;
    suite.refused(&status)?;
    suite.json(&passed.state, &watched)?;
    suite.check("checkpoint completion, status, attention and event schemas must agree with pinned evidence");

    let unicode_log = suite.path("audit-partial-utf8.log");
    let prefix = b"EVENT progress: complete\n";
    fs::write(
        &unicode_log,
        [prefix.as_slice(), b"EVENT heartbeat: ", &[0xcf]].concat(),
    )?;
    events(suite, &passed, &unicode_log)?;
    same!(
        suite.read(&passed.state)?["cursors"][unicode_log.as_str()]["bytes"],
        prefix.len()
    );
    fs::write(
        &unicode_log,
        [fs::read(&unicode_log)?.as_slice(), &[0x80, 0x0a]].concat(),
    )?;
    events(suite, &passed, &unicode_log)?;
    let after = suite.read(&passed.state)?;
    same!(
        items(&after["events"])?
            .last()
            .context("the state holds no event")?["detail"],
        "π"
    );
    suite.check(
        "watcher ingestion waits for an incomplete UTF-8 tail without dropping complete lines",
    );

    for name in ["analysis.json", "manifest.json"] {
        let out = suite.path(&format!("audit-collision-{name}"));
        refused_before_publication(suite, &passed, &out, &format!("{out}/{name}"))?;
    }
    let same_path = suite.path("audit-state-is-output");
    refused_before_publication(suite, &passed, &same_path, &same_path)?;
    let lock_state = suite.path("audit-lock-state.json");
    refused_before_publication(
        suite,
        &passed,
        &format!("{lock_state}.lock/analysis"),
        &lock_state,
    )?;
    let real_out = suite.path("audit-real-out");
    let alias_out = suite.path("audit-alias-out");
    fs::create_dir(&real_out)?;
    symlink(&real_out, &alias_out)?;
    refused_before_publication(
        suite,
        &passed,
        &real_out,
        &format!("{alias_out}/analysis.json"),
    )?;
    let symlink_bundle = suite.path("audit-symlink-bundle");
    fs::create_dir(&symlink_bundle)?;
    symlink(&passed.analysis, format!("{symlink_bundle}/analysis.json"))?;
    let mut symlink_args = passed.args.clone();
    for (flag, value) in [
        ("--state", suite.path("audit-symlink-state.json")),
        ("--out", symlink_bundle.clone()),
    ] {
        let at = symlink_args
            .iter()
            .position(|part| part == flag)
            .context("the round has no such option")?;
        symlink_args[at + 1] = value;
    }
    suite.refused(&refs(&symlink_args))?;
    same!(
        Path::new(&symlink_bundle).join("manifest.json").exists(),
        false
    );
    suite.check("output and checkpoint collisions, including directory aliases and lock descendants, fail before publication");

    let baseline_pair = round(
        suite,
        "audit-baseline-pair",
        1000,
        &[],
        &failures,
        std::slice::from_ref(&passed.analysis),
        Some(&passed.report),
    )?;
    same!(baseline_pair.result["comparison"]["comparable"], true);
    same!(baseline_pair.result["comparison"]["paired"], count - 1);
    same!(
        baseline_pair.result["comparison"]["regressed"],
        json!([keys[1]])
    );
    let first = round(suite, "audit-latency-first", 1000, &[], &rows, &[], None)?;
    let slower = round(
        suite,
        "audit-latency-slower",
        2000,
        &[],
        &rows,
        std::slice::from_ref(&first.analysis),
        None,
    )?;
    let recovered = round(
        suite,
        "audit-latency-recovered",
        1500,
        &[],
        &rows,
        &[first.analysis, slower.analysis],
        None,
    )?;
    same!(recovered.result["stop"]["recommendation"], "continue");
    suite.check("baseline pairs exclude trace-invalid rows and meaningful latency recovery prevents plateau");

    let unreachable: Vec<Value> = rows
        .iter()
        .enumerate()
        .map(|(index, row)| {
            if index < 3 {
                with(row, json!({"outcome": "unreachable", "score": 0}))
            } else {
                row.clone()
            }
        })
        .collect();
    let mut classified = unreachable.clone();
    classified[0] = with(&unreachable[0], json!({"classification": "runner"}));
    classified[1] = with(&unreachable[1], json!({"classification": "infrastructure"}));
    let invalid_unreachable = round(
        suite,
        "audit-unreachable-invalid",
        1000,
        &[],
        &classified,
        &[],
        None,
    )?;
    same!(invalid_unreachable.result["scores"][0]["invalid"], 2);
    same!(invalid_unreachable.result["scores"][0]["unreachable"], 3);
    same!(invalid_unreachable.result["scores"][0]["valid"], count - 3);
    same!(invalid_unreachable.result["scores"][0]["validRate"], 1);
    same!(
        invalid_unreachable.result["stop"]["recommendation"],
        "stop_for_infrastructure"
    );
    same!(suite.read(&invalid_unreachable.state)?["attention"], true);
    let clean_second = round(
        suite,
        "audit-unreachable-second",
        1000,
        &[],
        &unreachable,
        std::slice::from_ref(&invalid_unreachable.analysis),
        None,
    )?;
    let clean_third = round(
        suite,
        "audit-unreachable-third",
        1000,
        &[],
        &unreachable,
        &[invalid_unreachable.analysis, clean_second.analysis],
        None,
    )?;
    same!(clean_third.result["stop"]["recommendation"], "continue");
    suite.check("unreachable invalid rows request attention, prevent historical plateau and leave valid denominators unduplicated");
    Ok(())
}
