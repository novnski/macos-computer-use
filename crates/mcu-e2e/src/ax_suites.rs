use crate::ax_fixture::{self as ax, Fixture, elements, span};
use anyhow::{Result, bail, ensure};
use serde_json::Value;
use std::path::Path;
pub const TEXT_SUITES: &[&str] = &["rust-values", "rust-select-text", "rust-insert-text"];
pub use crate::ax_notices::SUITES as NOTICE_SUITES;
pub const POLICY_SUITES: &[&str] = &["rust-protected-target", "rust-blocklist"];
pub const SUITES: &[&str] = &[
    "rust-distractions",
    "rust-lookalikes",
    "rust-web-lookalikes",
    "rust-press",
    "rust-actions",
    "rust-read-budget",
    "rust-protected-target",
    "rust-blocklist",
    "rust-values",
    "rust-select-text",
    "rust-insert-text",
];
fn spans(trace: &[Value], name: &str, success: usize, refused: usize, exact: bool) -> Result<()> {
    let count = |outcome: &str| {
        trace
            .iter()
            .filter(|e| span(e, name) && e["fields"]["outcome"] == outcome)
            .count()
    };
    ensure!(
        count("success") == success
            && if exact {
                count("refused") == refused
            } else {
                count("refused") >= refused
            },
        "unexpected {name} trace span counts"
    );
    Ok(())
}
pub fn run(root: &Path, suite: &str) -> Result<()> {
    match suite {
        "rust-actions" => ax::run(
            root,
            suite,
            "allowlisted-value-actions",
            Fixture::Batch,
            crate::ax_actions::run,
            |t, _, _| spans(t, "engine.ax_action", 2, 1, true),
        ),
        "rust-press" => ax::run(
            root,
            suite,
            "single-use-axpress",
            Fixture::Batch,
            crate::ax_press::run,
            |t, _, _| spans(t, "engine.press", 7, 4, false),
        ),
        "rust-read-budget" => ax::run(
            root,
            suite,
            "cyclic-accessibility-tree",
            Fixture::ReadBudget,
            crate::ax_read_budget::run,
            |t, _, r| {
                let count = elements(&r["observation"])?.len();
                ensure!(
                    t.iter()
                        .any(|e| span(e, "engine.observe") && e["fields"]["elements"] == count),
                    "missing bounded observation trace"
                );
                Ok(())
            },
        ),
        "rust-values" => ax::run(
            root,
            suite,
            "secure-value-redaction",
            Fixture::NativeActions,
            crate::ax_text::values,
            |trace, _, report| {
                ensure!(
                    trace.iter().any(|e| span(e, "engine.observe")
                        && e["fields"]["elements"].as_u64().is_some_and(|n| n > 0)),
                    "missing observed element count"
                );
                ensure!(
                    !serde_json::to_string(report)?.contains("hunter2"),
                    "secure field content in evidence"
                );
                Ok(())
            },
        ),
        "rust-select-text" => ax::run(
            root,
            suite,
            "utf16-selection",
            Fixture::NativeActions,
            crate::ax_text::select_text,
            |trace, raw, _| {
                ensure!(
                    !raw.contains(crate::ax_text::UNICODE),
                    "selected content in telemetry"
                );
                spans(trace, "engine.select_text", 2, 3, true)
            },
        ),
        "rust-insert-text" => ax::run(
            root,
            suite,
            "selected-text-insertion",
            Fixture::NativeActions,
            crate::ax_text::insert_text,
            |trace, raw, _| {
                ensure!(
                    ![
                        crate::ax_text::INSERT,
                        crate::ax_text::FIRST,
                        crate::ax_text::SECOND
                    ]
                    .iter()
                    .any(|s| raw.contains(s)),
                    "inserted content in telemetry"
                );
                spans(trace, "engine.insert_text", 2, 2, true)
            },
        ),
        "rust-protected-target" => ax::run(
            root,
            suite,
            "executable-fallback",
            Fixture::ProtectedTarget,
            crate::ax_policy::protected,
            crate::ax_policy::protected_trace,
        ),
        "rust-blocklist" => ax::run(
            root,
            suite,
            "explicit-blocked-app",
            Fixture::Finance,
            crate::ax_policy::blocklist,
            crate::ax_policy::blocklist_trace,
        ),
        name if NOTICE_SUITES.contains(&name) => crate::ax_notices::run(root, suite),
        _ => bail!("unknown AX suite {suite}"),
    }
}
