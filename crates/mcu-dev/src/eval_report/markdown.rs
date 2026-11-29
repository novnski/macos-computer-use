//! The Markdown half of the round report: scores, outcomes, categories, tool errors, the
//! comparison with the previous round and one entry per failed task.
use super::{
    OUTCOMES, Outcome, Row, basename,
    js::{self, Json},
};
use anyhow::{Result, ensure};
use indexmap::IndexMap;
use std::collections::HashMap;

fn percent(part: usize, whole: usize) -> String {
    if whole == 0 {
        return "–".into();
    }
    format!("{}%", ((part as f64 / whole as f64) * 100.0).round() as i64)
}

fn count(rows: &[Row], test: impl Fn(&Row) -> bool) -> usize {
    rows.iter().filter(|row| test(row)).count()
}

/// The Markdown report and the number of failed tasks.
pub(super) fn render(
    round: &str,
    run_dirs: &[&str],
    results: &[Row],
    before: Option<&HashMap<String, bool>>,
    collator: &js::Collator,
) -> Result<(String, usize)> {
    let passed = |row: &Row| row.outcome == Outcome::Passed;
    let mut cost = 0.0;
    for row in results {
        cost += match &row.cost_usd {
            Json::Bool(flag) => f64::from(u8::from(*flag)),
            _ => row.cost()?,
        };
    }
    let runs: Vec<_> = run_dirs
        .iter()
        .map(|dir| format!("`{}`", basename(dir)))
        .collect();
    let mut lines = vec![
        format!("# Benchmark round {round}"),
        String::new(),
        format!(
            "Runs: {}. Tasks: {}. Cost: ${}.",
            runs.join(", "),
            results.len(),
            js::fixed(cost, 2)
        ),
        String::new(),
        "## Scores".into(),
        String::new(),
        "| Suite | Tasks | Passed | Score | Reachable tasks | Score on reachable |".into(),
        "|---|---|---|---|---|---|".into(),
    ];
    let mut families: Vec<&str> = Vec::new();
    let mut categories: IndexMap<String, (usize, usize)> = IndexMap::new();
    for row in results {
        if !families.contains(&row.family.as_str()) {
            families.push(&row.family);
        }
        let group = categories
            .entry(format!("{} / {}", row.family, row.category))
            .or_default();
        group.0 += usize::from(passed(row));
        group.1 += 1;
    }
    for family in families {
        let all = count(results, |row| row.family == family);
        let won = count(results, |row| row.family == family && passed(row));
        let reachable = count(results, |row| {
            row.family == family && row.outcome != Outcome::Unreachable
        });
        lines.push(format!(
            "| {family} | {all} | {won} | {} | {reachable} | {} |",
            percent(won, all),
            percent(won, reachable)
        ));
    }
    lines.extend(["", "## Outcomes", "", "| Outcome | Tasks |", "|---|---|"].map(String::from));
    for (outcome, _, text) in OUTCOMES {
        let tasks = count(results, |row| row.outcome == outcome);
        if tasks > 0 {
            lines.push(format!("| {text} | {tasks} |"));
        }
    }
    lines.extend(
        [
            "",
            "## By category",
            "",
            "| Suite / category | Passed | Tasks |",
            "|---|---|---|",
        ]
        .map(String::from),
    );
    for (key, (won, all)) in &categories {
        lines.push(format!("| {key} | {won} | {all} |"));
    }

    let mut failed: Vec<&Row> = results
        .iter()
        .filter(|row| !matches!(row.outcome, Outcome::Passed | Outcome::Unreachable))
        .collect();
    let mut error_totals: IndexMap<&str, (u64, Vec<String>)> = IndexMap::new();
    for row in failed.iter().copied() {
        for (key, calls) in &row.errors {
            let entry = error_totals.entry(key.as_str()).or_default();
            entry.0 += calls;
            entry.1.push(row.short_task()?);
        }
    }
    lines.extend(
        [
            "",
            "## Tool errors in failed tasks",
            "",
            "| Tool:error | Calls | Failed tasks | Examples |",
            "|---|---|---|---|",
        ]
        .map(String::from),
    );
    let mut error_totals: Vec<_> = error_totals.into_iter().collect();
    error_totals.sort_by_key(|(_, (_, tasks))| std::cmp::Reverse(tasks.len()));
    for (key, (calls, tasks)) in error_totals {
        let examples = &tasks[..tasks.len().min(4)];
        lines.push(format!(
            "| `{}` | {calls} | {} | {} |",
            key.replace('|', "/"),
            tasks.len(),
            examples.join(", ")
        ));
    }

    if let Some(before) = before {
        let was = |row: &Row| before.get(&row.key()).copied();
        let compared = count(results, |row| was(row).is_some());
        lines.push(String::new());
        lines.push("## Against the previous round".into());
        lines.push(String::new());
        lines.push(format!(
            "Same tasks: {compared}. Passed before: {}, now: {}. Newly passing: {}. Newly failing: {}.",
            count(results, |row| was(row) == Some(true)),
            count(results, |row| was(row).is_some() && passed(row)),
            count(results, |row| was(row) == Some(false) && passed(row)),
            count(results, |row| was(row) == Some(true) && !passed(row)),
        ));
        for row in results {
            if was(row) == Some(true) && !passed(row) {
                lines.push(format!(
                    "- Newly failing: `{}` {}/{}: {}",
                    row.short_task()?,
                    row.family,
                    row.category,
                    row.cause
                ));
            }
        }
    }

    lines.extend(["", "## Failed tasks", ""].map(String::from));
    failed.sort_by(|left, right| collator.compare(&left.cause, &right.cause));
    for row in &failed {
        let apps = row.apps.join(", ");
        let errors: Vec<_> = row
            .errors
            .iter()
            .map(|(key, calls)| format!("{key} ×{calls}"))
            .collect();
        let errors = errors.join(", ");
        lines.push(format!(
            "### `{}` {}/{} ({}): {}",
            row.short_task()?,
            row.family,
            row.category,
            if apps.is_empty() {
                "no app named"
            } else {
                &apps
            },
            row.outcome.text()
        ));
        lines.push(String::new());
        lines.push(format!("- Task: {}", js::slice(&row.instruction, 240)));
        lines.push(format!(
            "- Steps {}, calls {}, ${}. Main error: {}.",
            js::string(&row.steps),
            js::string(&row.tool_calls),
            js::fixed(row.cost()?, 3),
            row.cause
        ));
        lines.push(format!(
            "- Errors: {}",
            if errors.is_empty() { "none" } else { &errors }
        ));
        match &row.system_dialogs {
            Json::Array(dialogs) if !dialogs.is_empty() => lines.push(format!(
                "- System dialog at the end: {}",
                js::slice(&js::join(dialogs, "; "), 200)
            )),
            Json::Array(_) | Json::Number(_) | Json::Bool(_) => {}
            dialogs => ensure!(
                !js::truthy(dialogs.get("length")) && dialogs.as_str().is_none_or(str::is_empty),
                "{}/summary.json: systemDialogs is not a list",
                row.episode
            ),
        }
        if !row.last_words.is_empty() {
            lines.push(format!("- Last words: {}", row.last_words));
        }
        lines.push(format!("- Artifacts: `{}`", row.episode));
        lines.push(String::new());
    }
    Ok((format!("{}\n", lines.join("\n")), failed.len()))
}
