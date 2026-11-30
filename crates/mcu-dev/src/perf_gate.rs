//! `perf-gate`: the performance gate of `e2e/bench.ts` (docs/features/evaluation.md,
//! "Performance gate"), with every check and text of `gate` in `e2e/perf-gate.ts` at 0c258198.
//!
//! Input: `{"baseline": <JSON.stringify(baseline)>, "candidate": <JSON.stringify(candidate)>,
//! "budgets": {"actionP50Ms", "actionP95Ms", "noise", "toolsListBytes"}}`, each budget as the
//! caller's `String(number)` so NaN and Infinity survive. An absent result is `undefined`.
//! Output: one JSON string holding `JSON.stringify({rows, failed, markdown})`, so lone surrogate
//! halves and key order reach the caller as JavaScript would have built them.
//!
//! Values keep their JavaScript meaning (`read.rs`): `+` on a string concatenates, `<=` compares
//! two strings by UTF-16 units, missing fields are `undefined`, and every read that threw in the
//! frozen gate fails here. A percentile over two or more items that are not numbers has an
//! engine-defined order in JavaScript: the first pass answers `{"sort": [lists]}` instead, the
//! caller sorts those lists with the frozen comparator, and the second pass, given
//! `"sorted": <JSON text of the sorted lists>`, takes each back in call order.
mod read;

use crate::eval_report::js::{self, Json};
use anyhow::{Context, Result};
use read::{
    V, add, array, begin, finish, fmt, gt, le, load_range, measured, num, number, percentile,
    profile_tokens, prop, round, status, task_tokens, text, truthy, walls,
};
use serde_json::Value;

const DATA_FLAG: &str = "[untrusted data]";
const PROFILES: [(&str, &str); 3] = [
    ("claudeCode", "Claude Code"),
    ("codex", "Codex"),
    ("executor", "Executor"),
];
const UNSET: &str = "–";
const BASELINE: &str = "≤ baseline";

struct Budgets {
    action_p50: f64,
    action_p95: f64,
    noise: f64,
    tools_list: f64,
}

struct Row {
    check: String,
    baseline: String,
    candidate: String,
    budget: String,
    result: &'static str,
    note: Option<String>,
}

fn row(check: String, baseline: String, candidate: String, budget: String) -> Row {
    Row {
        check,
        baseline,
        candidate,
        budget,
        result: "pass",
        note: None,
    }
}

fn verdict(pass: bool) -> &'static str {
    if pass { "pass" } else { "FAIL" }
}

fn measured_status(result: &V, scenario: &str) -> Result<bool> {
    Ok(status(result, scenario)?.as_ref().and_then(Json::as_str) == Some("measured"))
}

pub(super) fn run(input: Value) -> Result<Value> {
    let side = |key: &str| -> Result<V> {
        input
            .get(key)
            .and_then(Value::as_str)
            .map(js::parse)
            .transpose()
    };
    let budgets = input
        .get("budgets")
        .context("perf-gate needs the budgets")?;
    let budget = |key: &str| -> Result<f64> {
        let text = budgets
            .get(key)
            .and_then(Value::as_str)
            .with_context(|| format!("budget {key} is the caller's String(number)"))?;
        Ok(js::number(Some(&Json::string(text))))
    };
    let budgets = Budgets {
        action_p50: budget("actionP50Ms")?,
        action_p95: budget("actionP95Ms")?,
        noise: budget("noise")?,
        tools_list: budget("toolsListBytes")?,
    };
    let sorted = match input.get("sorted") {
        None => None,
        Some(Value::String(text)) => match js::parse(text)? {
            Json::Array(lists) => Some(
                lists
                    .into_iter()
                    .map(|list| match list {
                        Json::Array(items) => Ok(items),
                        _ => anyhow::bail!("each sorted list is an array"),
                    })
                    .collect::<Result<Vec<_>>>()?,
            ),
            _ => anyhow::bail!("sorted is the JSON text of an array of lists"),
        },
        Some(_) => anyhow::bail!("sorted is the JSON text of the sorted lists"),
    };
    let second = sorted.is_some();
    begin(sorted);
    let gated = gate(&side("baseline")?, &side("candidate")?, &budgets);
    let wanted = finish()?;
    let (rows, failed, markdown) = gated?;
    if !second && !wanted.is_empty() {
        let lists = wanted.into_iter().map(Json::Array).collect();
        let request = Json::Object(vec![("sort".into(), Json::Array(lists))]);
        return Ok(Value::String(js::stringify(&request)));
    }
    let rows = rows
        .into_iter()
        .map(|row| {
            let mut entries = vec![
                ("check".into(), Json::String(row.check)),
                ("baseline".into(), Json::String(row.baseline)),
                ("candidate".into(), Json::String(row.candidate)),
                ("budget".into(), Json::String(row.budget)),
                ("result".into(), Json::string(row.result)),
            ];
            if let Some(note) = row.note {
                entries.push(("note".into(), Json::String(note)));
            }
            Json::Object(entries)
        })
        .collect();
    let verdict = Json::Object(vec![
        ("rows".into(), Json::Array(rows)),
        ("failed".into(), Json::Number(failed as f64)),
        ("markdown".into(), Json::String(markdown)),
    ]);
    Ok(Value::String(js::stringify(&verdict)))
}

enum Limit {
    Plus(f64),
    Times(f64),
}

type Gate = (Vec<Row>, usize, String);

fn gate(baseline: &V, candidate: &V, budgets: &Budgets) -> Result<Gate> {
    let mut rows: Vec<Row> = Vec::new();
    let allowance = 1.0 + budgets.noise;
    let noise = js::number_text(budgets.noise * 100.0);

    let compare_time = |rows: &mut Vec<Row>,
                        check: String,
                        scenario: &str,
                        q: f64,
                        limit: Limit,
                        budget: String|
     -> Result<()> {
        let base = percentile(walls(&measured(baseline, scenario)?)?, q)?;
        let candidate_status = status(candidate, scenario)?;
        let cand = percentile(walls(&measured(candidate, scenario)?)?, q)?;
        if base.is_none() {
            rows.push(Row {
                result: "n/a",
                note: Some("not in baseline".into()),
                ..row(check, UNSET.into(), fmt(&cand, " ms")?, budget)
            });
            return Ok(());
        }
        if candidate_status.as_ref().and_then(Json::as_str) != Some("measured") || cand.is_none() {
            rows.push(Row {
                result: "FAIL",
                note: Some(format!("candidate scenario {}", text(&candidate_status)?)),
                ..row(check, fmt(&base, " ms")?, fmt(&cand, " ms")?, budget)
            });
            return Ok(());
        }
        let limit = match limit {
            Limit::Plus(amount) => add(&base, &num(amount))?,
            Limit::Times(factor) => num(number(&base)? * factor),
        };
        let pass = le(&cand, &limit)?;
        let note = if pass {
            None
        } else {
            Some(format!(
                "+{}",
                fmt(&num(number(&cand)? - number(&base)?), " ms")?
            ))
        };
        rows.push(Row {
            result: verdict(pass),
            note,
            ..row(
                check,
                fmt(&base, " ms")?,
                fmt(&cand, " ms")?,
                format!("{budget} (≤ {})", fmt(&limit, " ms")?),
            )
        });
        Ok(())
    };

    let flag_item = format!("{{\"type\":\"text\",\"text\":\"{DATA_FLAG}\"}},");
    let flag_tokens = |profile: &str| -> f64 {
        let length = if profile == "executor" {
            flag_item.len()
        } else {
            DATA_FLAG.len()
        };
        (length as f64 / 4.0).ceil()
    };
    let compare_tokens = |rows: &mut Vec<Row>,
                          check: String,
                          base: Vec<V>,
                          cand: Vec<V>,
                          candidate_ok: bool,
                          extra: f64|
     -> Result<()> {
        let b = percentile(base, 0.5)?;
        let c = percentile(cand, 0.5)?;
        if b.is_none() {
            rows.push(Row {
                result: "n/a",
                note: Some("baseline has no such profile".into()),
                ..row(check, UNSET.into(), fmt(&c, "")?, BASELINE.into())
            });
            return Ok(());
        }
        if !candidate_ok || c.is_none() {
            rows.push(Row {
                result: "FAIL",
                note: Some("candidate not measured".into()),
                ..row(check, fmt(&b, "")?, fmt(&c, "")?, BASELINE.into())
            });
            return Ok(());
        }
        let pass = le(&c, &add(&b, &num(extra))?)?;
        let budget = if extra != 0.0 && !extra.is_nan() {
            format!(
                "≤ baseline + {} (untrusted-data flag)",
                js::number_text(extra)
            )
        } else {
            BASELINE.into()
        };
        let note = if pass {
            None
        } else {
            let (c, b) = (number(&c)?, number(&b)?);
            Some(format!(
                "+{} %",
                js::number_text(round((c - b) / b * 100.0))
            ))
        };
        rows.push(Row {
            result: verdict(pass),
            note,
            ..row(check, fmt(&b, "")?, fmt(&c, "")?, budget)
        });
        Ok(())
    };

    for action in ["click", "type", "press_key", "scroll", "set_value"] {
        for (q, amount, label) in [
            (0.5, budgets.action_p50, "p50"),
            (0.95, budgets.action_p95, "p95"),
        ] {
            compare_time(
                &mut rows,
                format!("{action} {label}"),
                action,
                q,
                Limit::Plus(amount),
                format!("+{} ms", js::number_text(amount)),
            )?;
        }
    }
    for scenario in [
        "observe.default",
        "observe.limit10",
        "observe.screenshot",
        "screenshot",
    ] {
        compare_time(
            &mut rows,
            format!("{scenario} p50"),
            scenario,
            0.5,
            Limit::Times(allowance),
            format!("no slower (+{noise} %)"),
        )?;
        for (profile, label) in PROFILES {
            compare_tokens(
                &mut rows,
                format!("{scenario} tokens, {label}"),
                profile_tokens(&measured(baseline, scenario)?, profile)?,
                profile_tokens(&measured(candidate, scenario)?, profile)?,
                measured_status(candidate, scenario)?,
                0.0,
            )?;
        }
    }

    let tools_budget = format!("≤ {}", js::number_text(budgets.tools_list));
    let tools_check = "tools/list bytes (default profile)".to_string();
    let candidate_schema = prop(candidate, "schema")?;
    if truthy(&candidate_schema) {
        let baseline_schema = prop(baseline, "schema")?;
        let base = if truthy(&baseline_schema) {
            format!(
                "{} ({} tools)",
                text(&prop(&baseline_schema, "totalBytes")?)?,
                text(&prop(&baseline_schema, "tools")?)?
            )
        } else {
            UNSET.into()
        };
        let total = prop(&candidate_schema, "totalBytes")?;
        let tools = prop(&candidate_schema, "tools")?;
        let shown = format!("{} ({} tools)", text(&total)?, text(&tools)?);
        let pass = le(&total, &num(budgets.tools_list))?;
        let note = if pass {
            None
        } else {
            let over = number(&total)? - budgets.tools_list;
            Some(format!("+{} bytes over", js::number_text(over)))
        };
        rows.push(Row {
            result: verdict(pass),
            note,
            ..row(tools_check, base, shown, tools_budget)
        });
    } else {
        rows.push(Row {
            result: "FAIL",
            note: Some("candidate has no schema report".into()),
            ..row(tools_check, UNSET.into(), UNSET.into(), tools_budget)
        });
    }

    for mode in ["single-tools", "js-cell"] {
        tasks(&mut rows, baseline, candidate, mode, allowance, &noise)?;
        let scenario = format!("task.{mode}");
        let candidate_runs = runs(candidate, mode)?;
        for (profile, label) in PROFILES {
            compare_tokens(
                &mut rows,
                format!("{scenario} tokens, {label}"),
                task_tokens(baseline, &scenario, profile)?,
                task_tokens(candidate, &scenario, profile)?,
                !candidate_runs.is_empty(),
                if mode == "js-cell" {
                    flag_tokens(profile)
                } else {
                    0.0
                },
            )?;
        }
    }

    let failed = rows.iter().filter(|row| row.result == "FAIL").count();
    let markdown = markdown(baseline, candidate, &rows, failed)?;
    Ok((rows, failed, markdown))
}

/// The non-warmup runs of one task mode.
fn runs(result: &V, mode: &str) -> Result<Vec<V>> {
    let mut found = Vec::new();
    for task in array(result, "tasks")? {
        let task = Some(task);
        let same_mode = prop(&task, "mode")?.as_ref().and_then(Json::as_str) == Some(mode);
        if same_mode && !truthy(&prop(&task, "warmup")?) {
            found.push(task);
        }
    }
    Ok(found)
}

fn passed(tasks: &[V]) -> Result<Vec<V>> {
    let mut found = Vec::new();
    for task in tasks {
        if truthy(&prop(task, "passed")?) {
            found.push(task.clone());
        }
    }
    Ok(found)
}

/// The two task rows: every run passed, and the wall time of passed runs.
fn tasks(
    rows: &mut Vec<Row>,
    baseline: &V,
    candidate: &V,
    mode: &str,
    allowance: f64,
    noise: &str,
) -> Result<()> {
    let scenario = format!("task.{mode}");
    let base_runs = runs(baseline, mode)?;
    let cand_runs = runs(candidate, mode)?;
    let base_passed = passed(&base_runs)?;
    let cand_passed = passed(&cand_runs)?;
    let all_passed = !cand_runs.is_empty() && cand_passed.len() == cand_runs.len();
    rows.push(Row {
        result: verdict(all_passed),
        ..row(
            format!("{scenario} runs passed"),
            format!("{}/{}", base_passed.len(), base_runs.len()),
            format!("{}/{}", cand_passed.len(), cand_runs.len()),
            "all".into(),
        )
    });
    let base = percentile(walls(&base_passed)?, 0.5)?;
    let cand = percentile(walls(&cand_passed)?, 0.5)?;
    if base.is_none() {
        rows.push(Row {
            result: "n/a",
            note: Some("not in baseline".into()),
            ..row(
                format!("{scenario} wall"),
                UNSET.into(),
                fmt(&cand, " ms")?,
                "no worse".into(),
            )
        });
        return Ok(());
    }
    let limit = num(number(&base)? * allowance);
    let pass = cand.is_some() && le(&cand, &limit)?;
    let note = if cand.is_some() && gt(&cand, &limit)? {
        Some(format!(
            "+{}",
            fmt(&num(number(&cand)? - number(&base)?), " ms")?
        ))
    } else {
        None
    };
    rows.push(Row {
        result: verdict(pass),
        note,
        ..row(
            format!("{scenario} wall (sum of calls)"),
            fmt(&base, " ms")?,
            fmt(&cand, " ms")?,
            format!("no worse (+{noise} %, ≤ {})", fmt(&limit, " ms")?),
        )
    });
    Ok(())
}

fn markdown(baseline: &V, candidate: &V, rows: &[Row], failed: usize) -> Result<String> {
    let mut repeats = f64::INFINITY;
    for scenario in ["click", "observe.default"] {
        let count = measured(candidate, scenario)?.len();
        repeats = repeats.min(if count == 0 {
            f64::INFINITY
        } else {
            count as f64
        });
    }
    let side = |result: &V| -> Result<String> {
        let environment = prop(result, "environment")?;
        Ok(format!(
            "{} ({}), {} repetitions, load {}, worker {}.",
            text(&prop(&environment, "commit")?)?,
            text(&prop(result, "startedAt")?)?,
            text(&prop(result, "repeat")?)?,
            load_range(result)?,
            text(&prop(&environment, "workerBuildId")?)?,
        ))
    };
    let headline = match failed {
        0 => "PASS".to_string(),
        1 => "FAIL (1 breach)".into(),
        n => format!("FAIL ({n} breaches)"),
    };
    let few = if repeats < 10.0 {
        " Fewer than 10 measured repetitions: p95 is unreliable; rerun with --repeat 20."
    } else {
        ""
    };
    let mut lines = vec![
        format!(
            "# Performance gate: {} vs {}",
            text(&prop(candidate, "label")?)?,
            text(&prop(baseline, "label")?)?
        ),
        String::new(),
        format!("- Verdict: **{headline}**"),
        format!("- Baseline: {}", side(baseline)?),
        format!("- Candidate: {}{few}", side(candidate)?),
        "- Shared development Mac; medians and nearest-rank p95. Tokens are estimates (4 bytes per text token, images after the Claude downscale).".into(),
        String::new(),
        "| Check | Baseline | Candidate | Budget | Result | Note |".into(),
        "| --- | --- | --- | --- | --- | --- |".into(),
    ];
    for row in rows {
        lines.push(format!(
            "| {} | {} | {} | {} | {} | {} |",
            row.check,
            row.baseline,
            row.candidate,
            row.budget,
            row.result,
            row.note.as_deref().unwrap_or("")
        ));
    }
    Ok(format!("{}\n", lines.join("\n")))
}
