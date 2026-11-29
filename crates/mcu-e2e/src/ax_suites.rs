use crate::ax_fixture::{self as ax, elements, span};
use anyhow::{Result, bail, ensure};
use serde_json::Value;
use std::path::Path;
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
            crate::ax_actions::run,
            |t, _| spans(t, "engine.ax_action", 2, 1, true),
        ),
        "rust-press" => ax::run(
            root,
            suite,
            "single-use-axpress",
            crate::ax_press::run,
            |t, _| spans(t, "engine.press", 7, 4, false),
        ),
        "rust-read-budget" => ax::run(
            root,
            suite,
            "cyclic-accessibility-tree",
            crate::ax_read_budget::run,
            |t, r| {
                let count = elements(&r["observation"])?.len();
                ensure!(
                    t.iter()
                        .any(|e| span(e, "engine.observe") && e["fields"]["elements"] == count),
                    "missing bounded observation trace"
                );
                Ok(())
            },
        ),
        _ => bail!("unknown AX suite {suite}"),
    }
}
