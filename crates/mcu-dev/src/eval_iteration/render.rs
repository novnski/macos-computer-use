//! Metadata-only Markdown artifacts of the offline iteration controller.
use super::js::{self, Json};
use super::plan::LAYERS;
use super::value::{is, list, number, strings, text};

/// Line breaks and table bars become spaces, and Markdown punctuation is escaped.
fn markdown_text(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for c in value.chars() {
        match c {
            '\r' | '\n' | '|' => out.push(' '),
            '\\' | '`' | '*' | '_' | '{' | '}' | '[' | ']' | '(' | ')' | '#' | '+' | '.' | '!'
            | '<' | '>' | '-' => {
                out.push('\\');
                out.push(c);
            }
            other => out.push(other),
        }
    }
    out
}

fn percent(value: Option<&Json>) -> String {
    match value {
        Some(Json::Number(rate)) => format!("{}%", js::fixed(rate * 100.0, 1)),
        _ => "unavailable".into(),
    }
}

fn escaped_list(value: &Json, key: &str, separator: &str) -> String {
    strings(value, key)
        .iter()
        .map(|item| markdown_text(item))
        .collect::<Vec<_>>()
        .join(separator)
}

pub fn dashboard(result: &Json) -> String {
    let stop = result.get("stop").cloned().unwrap_or(Json::Null);
    let comparison = result.get("comparison").cloned().unwrap_or(Json::Null);
    let whole = |value: &Json, key: &str| js::number_text(number(value, key));
    let mut lines = vec![
        format!("# Benchmark iteration {}", markdown_text(text(result, "round"))),
        String::new(),
        format!(
            "Commit: {}. Mode: {}. Plan: {}.",
            text(result, "commit"),
            text(result, "mode"),
            text(result, "planDigest")
        ),
        String::new(),
        format!(
            "Decision: **{}**. {}",
            text(&stop, "recommendation"),
            strings(&stop, "reasons").join(" ")
        ),
        String::new(),
        "| Suite | Observed/planned | Passed | Invalid | Unreachable | Raw score | Valid score | Wilson 95% |".into(),
        "| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |".into(),
    ];
    for row in list(result, "scores") {
        let interval = match row.get("wilson95") {
            Some(Json::Array(bounds)) => bounds
                .iter()
                .map(|bound| percent(Some(bound)))
                .collect::<Vec<_>>()
                .join(" to "),
            _ => "unavailable".into(),
        };
        lines.push(format!(
            "| {} | {}/{} | {} | {} | {} | {} | {} | {interval} |",
            markdown_text(text(row, "family")),
            whole(row, "observed"),
            whole(row, "planned"),
            whole(row, "passed"),
            whole(row, "invalid"),
            whole(row, "unreachable"),
            percent(row.get("rawRate")),
            percent(row.get("validRate")),
        ));
    }
    let latency = match result.get("iterationLatencyMs") {
        Some(Json::Number(latency)) => js::number_text(*latency),
        _ => "unavailable".into(),
    };
    lines.extend([
        String::new(),
        format!(
            "Paired valid tasks: {}; newly passing: {}; newly failing: {}; comparable protocol: {}.",
            whole(&comparison, "paired"),
            list(&comparison, "fixed").len(),
            list(&comparison, "regressed").len(),
            js::string_or_undefined(comparison.get("comparable"))
        ),
        format!(
            "Spend: ${}. Iteration latency: {latency} ms. Missing tasks: {}.",
            js::fixed(number(result, "costUsd"), 4),
            list(result, "missingTasks").len()
        ),
        format!(
            "Correlated runner/infrastructure alerts: {}. Nonterminal alerts do not establish a task cause.",
            list(result, "traceAlerts").len()
        ),
        String::new(),
        "| Failure classification | Tasks | High confidence |".into(),
        "| --- | ---: | ---: |".into(),
    ]);
    for classification in LAYERS.iter().chain(&["needs_review"]) {
        let rows: Vec<&Json> = list(result, "triage")
            .iter()
            .filter(|row| is(row.get("classification"), classification))
            .collect();
        lines.push(format!(
            "| {classification} | {} | {} |",
            rows.len(),
            rows.iter()
                .filter(|row| is(row.get("confidence"), "high"))
                .count()
        ));
    }
    lines.push(String::new());
    lines.extend(
        strings(result, "warnings")
            .iter()
            .map(|warning| format!("- {warning}")),
    );
    lines.extend([
        String::new(),
        "Issue batches are drafts in issues.json and issues.md. This controller never runs a lab command, sends a message, merges, stops a VM or handles a credential.".into(),
        String::new(),
    ]);
    lines.join("\n")
}

pub fn issue_markdown(result: &Json) -> String {
    let mut lines = vec![
        format!(
            "# Issue batch {} (UNSENT)",
            markdown_text(text(result, "round"))
        ),
        String::new(),
    ];
    for issue in list(result, "issues") {
        lines.push(format!(
            "## {}: {} / {}",
            text(issue, "id"),
            text(issue, "classification"),
            markdown_text(text(issue, "code"))
        ));
        lines.push(String::new());
        lines.push(format!(
            "Confidence: {}. Phase: {}. Tasks: {}.",
            text(issue, "confidence"),
            markdown_text(text(issue, "phase")),
            escaped_list(issue, "tasks", ", ")
        ));
        lines.push(format!(
            "Expected: {}.",
            escaped_list(issue, "expected", "; ")
        ));
        lines.push(format!(
            "Matching E2E suites: {}.",
            escaped_list(issue, "verificationSuites", ", ")
        ));
        for entry in list(issue, "evidence") {
            let or_unavailable = |key: &str| match escaped_list(entry, key, ", ") {
                empty if empty.is_empty() => "unavailable".to_owned(),
                listed => listed,
            };
            lines.push(format!(
                "- {}: {}; {}; requests {}; traces {}",
                markdown_text(text(entry, "task")),
                markdown_text(text(entry, "observed")),
                markdown_text(text(entry, "episode")),
                or_unavailable("requestIds"),
                or_unavailable("artifacts")
            ));
        }
        lines.push(String::new());
    }
    lines.join("\n")
}
