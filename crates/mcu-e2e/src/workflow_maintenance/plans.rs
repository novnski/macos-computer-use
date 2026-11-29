//! Suite selection and source identity through the coordinator's `verify --plan`.
use super::{DEVELOPER, Suite, capture, suites};
use anyhow::{Context, Result, ensure};
use std::{fs, process::Command};

pub(super) fn verify(suite: &mut Suite) -> Result<()> {
    let native = capture(
        Command::new(&suite.driver)
            .arg("verify-plan")
            .arg("--evidence")
            .arg(suite.artifact.join("native-plan.json"))
            .current_dir(&suite.project),
        DEVELOPER,
    )?;
    ensure!(native.exit == 0, "verify-plan: {}", native.text());

    suite.git(&["init", "-b", "main"])?;
    fs::write(
        suite.fixture.join(".gitignore"),
        "artifacts/\ntarget/\n.env\n",
    )?;
    fs::write(
        suite.fixture.join("README.md"),
        "Synthetic workflow repository\n",
    )?;
    suite.git(&["add", "."])?;
    suite.git(&[
        "-c",
        "user.name=MCU E2E",
        "-c",
        "user.email=mcu-e2e@example.invalid",
        "commit",
        "-m",
        "fixture",
    ])?;

    let initial = suite.plan(&["verify", "--plan"])?;
    let default = suites(&initial)?;
    ensure!(
        default.contains(&"native") && default.contains(&"vm-workflow"),
        "default plan lacks its workflow and native suites: {default:?}"
    );
    ensure!(
        !default.contains(&"bench"),
        "default plan selected a benchmark"
    );
    let full = suite.plan(&["verify", "--all", "--plan"])?;
    let ordinary = suites(&full)?;
    ensure!(
        full["coverage"] == "full-ordinary",
        "--all coverage is {}",
        full["coverage"]
    );
    ensure!(
        default.iter().all(|name| ordinary.contains(name)),
        "the full plan omits a default suite"
    );
    ensure!(
        !ordinary
            .iter()
            .any(|name| *name == "bench" || name.starts_with("rust-action-perf")),
        "the ordinary matrix selected a manual lane"
    );

    // The low-level suite map must list the same names in the same order.
    let map = capture(
        Command::new(&suite.driver)
            .args(["vm", "suite-map"])
            .current_dir(&suite.project),
        DEVELOPER,
    )?;
    ensure!(map.exit == 0, "vm suite-map: {}", map.text());
    let listed = map.text();
    let listed: Vec<&str> = listed
        .trim()
        .split('\n')
        .map(|row| row.split('|').next().unwrap_or_default())
        .collect();
    ensure!(
        listed == ordinary,
        "suite map {listed:?} differs from the full plan {ordinary:?}"
    );

    suite.cli(
        &["verify", "--suite", "unknown", "--plan"],
        Some("Unknown suite"),
        &[],
    )?;
    suite.cli(
        &["verify", "--suite", "bench", "--plan"],
        Some("explicit approval and cost cap"),
        &[],
    )?;
    let paired = suite.plan(&[
        "verify",
        "--suite",
        "rust-action-perf",
        "--approved",
        "--max-usd",
        "1",
        "--plan",
    ])?;
    ensure!(
        suites(&paired)?.contains(&"rust-action-perf-main"),
        "the approved performance lane lost its paired baseline"
    );

    let runner = suite.fixture.join("crates/mcu-e2e/src");
    fs::create_dir_all(&runner)?;
    fs::write(runner.join("ax_press.rs"), "// changed fixture\n")?;
    let feature = suite.plan(&["verify", "--plan"])?;
    ensure!(
        suites(&feature)?.contains(&"rust-press"),
        "a changed runner source did not select its suite"
    );
    let digest = |plan: &serde_json::Value| -> Result<String> {
        Ok(plan["source"]["digest"]
            .as_str()
            .filter(|digest| !digest.is_empty())
            .context("plan has no source digest")?
            .to_owned())
    };
    ensure!(
        digest(&feature)? != digest(&initial)?,
        "an untracked source left the source digest unchanged"
    );

    fs::create_dir(suite.fixture.join("native"))?;
    fs::write(
        suite.fixture.join("native/Unknown.swift"),
        "// broad runtime change\n",
    )?;
    let broad = suite.plan(&["verify", "--plan"])?;
    ensure!(
        broad["coverage"] == "full-ordinary",
        "an unknown runtime source selected {}",
        broad["coverage"]
    );
    fs::remove_dir_all(suite.fixture.join("native"))?;
    fs::remove_dir_all(suite.fixture.join("crates"))?;
    Ok(())
}
