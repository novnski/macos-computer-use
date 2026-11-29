//! Guest CLI regressions: accidental smoke suites in an explicit run, lost dependency order,
//! under-testing mixed or renamed sources, and implicit selection of parked suites.
//! Crate selection must cover its validating callers, deduplicate explicit overlaps,
//! and reject unmapped crates without falling back to otherwise unrelated coverage.
use std::{env, fs, path::Path, process::Command};

use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};

fn git(root: &Path, args: &[&str]) -> Result<()> {
    let output = Command::new("git")
        .current_dir(root)
        .args([
            "-c",
            "user.name=MCU E2E",
            "-c",
            "user.email=plan@example.invalid",
            "-c",
            "core.hooksPath=/dev/null",
            "-c",
            "commit.gpgsign=false",
        ])
        .args(args)
        .output()?;
    ensure!(
        output.status.success(),
        "git {args:?}: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    Ok(())
}

fn scenarios(root: &Path, evidence: &mut Vec<Value>) -> Result<()> {
    let fixture = tempfile::tempdir()?;
    let repo = fixture.path();
    let binary = env::current_exe()?;
    let write = |path: &str| -> Result<()> {
        let file = repo.join(path);
        fs::create_dir_all(file.parent().context("Missing fixture parent")?)?;
        fs::write(file, "// planner fixture\n")?;
        Ok(())
    };
    let mut plan = |name: &str, args: &[&str], expected_error: Option<&str>| -> Result<Value> {
        let output = Command::new(&binary)
            .current_dir(root)
            .args(["plan", "--source-checkout"])
            .arg(repo)
            .args(args)
            .output()?;
        let stderr = String::from_utf8_lossy(&output.stderr);
        let stdout = serde_json::from_slice::<Value>(&output.stdout);
        evidence.push(
            json!({"scenario": name, "args": args, "exit": output.status.code(),
            "plan": stdout.as_ref().ok(), "stderr": stderr}),
        );
        if let Some(message) = expected_error {
            ensure!(
                !output.status.success() && stderr.contains(message),
                "{name}: expected {message}"
            );
            return Ok(Value::Null);
        }
        ensure!(output.status.success(), "{name}: {stderr}");
        stdout.with_context(|| format!("{name}: invalid plan output"))
    };
    git(repo, &["init", "-b", "main"])?;
    write("native/Shared.swift")?;
    write("literal^{commit}/entry")?;
    git(repo, &["add", "."])?;
    git(repo, &["commit", "-m", "Fixture baseline"])?;

    let baseline = plan("clean checkout", &[], None)?;
    let full = plan("ordinary matrix", &["--all"], None)?;
    let image = plan("image crate", &["--crate", "mcu-image"], None)?;
    ensure!(
        image["coverage"] == "selected"
            && image["suites"] == json!(["native-distribution", "rust-display-capture"]),
        "Unexpected image crate suites"
    );
    for (requested, expected) in [
        (vec!["gateway-rust"], vec!["gateway-rust"]),
        (vec!["gateway", "gateway-rust"], vec!["gateway"]),
        (vec!["gateway-rust", "gateway"], vec!["gateway"]),
    ] {
        let args: Vec<_> = requested
            .iter()
            .flat_map(|name| ["--suite", *name])
            .collect();
        let selected = plan("standalone and paired compatibility alias", &args, None)?;
        ensure!(
            selected["suites"] == json!(expected),
            "Alias changed for {requested:?}"
        );
    }
    let guard = plan(
        "substitution guard crate",
        &["--crate", "mcu-substitution-guard"],
        None,
    )?;
    ensure!(
        guard["suites"] == json!(["native-distribution", "rust-type-text-d3"]),
        "Guard package changes require distribution and preference restoration coverage"
    );
    let schema = plan(
        "tool schema crate and overlapping suite",
        &[
            "--crate",
            "mcu-tool-schema",
            "--suite",
            "native-distribution",
        ],
        None,
    )?;
    ensure!(
        schema["coverage"] == "selected"
            && schema["suites"] == json!(["native-distribution", "rust-search-projection"]),
        "Unexpected tool schema crate suites"
    );
    let all_image = plan(
        "ordinary matrix plus image crate",
        &["--all", "--crate", "mcu-image"],
        None,
    )?;
    let mut expected_all = full["suites"]
        .as_array()
        .context("Missing ordinary suites")?
        .clone();
    for suite in image["suites"].as_array().context("Missing image suites")? {
        if !expected_all.contains(suite) {
            expected_all.push(suite.clone());
        }
    }
    ensure!(
        all_image["coverage"] == "full-ordinary" && all_image["suites"] == json!(expected_all),
        "Full matrix lost crate coverage"
    );
    plan(
        "unmapped crate",
        &["--crate", "mcu-engine"],
        Some("Unsupported crate mcu-engine"),
    )?;
    plan(
        "missing crate",
        &["--crate"],
        Some("--crate requires a crate name"),
    )?;
    plan(
        "unknown suite",
        &["--suite", "constructor"],
        Some("Unknown suite"),
    )?;
    let paired = plan(
        "approved performance pair",
        &[
            "--suite",
            "rust-action-perf",
            "--approved",
            "--max-usd",
            "1",
        ],
        None,
    )?;
    ensure!(
        paired["suites"] == json!(["rust-action-perf-main", "rust-action-perf"]),
        "Unexpected paired suites"
    );

    let fixture_source = "crates/mcu-e2e/src/ax_fixture.rs";
    write(fixture_source)?;
    let shared = plan("shared AX fixture covers its native consumers", &[], None)?;
    let mut expected: Vec<String> = serde_json::from_value(baseline["suites"].clone())?;
    expected.extend(
        [
            "rust-actions",
            "rust-press",
            "rust-read-budget",
            "rust-foreground-policy",
            "rust-operator-state",
            "rust-observe",
            "rust-drag-slider",
            "rust-scroll-routing",
            "rust-protected-target",
            "rust-blocklist",
            "rust-distractions",
            "rust-lookalikes",
            "rust-web-lookalikes",
            "rust-values",
            "rust-insert-text",
        ]
        .map(str::to_owned),
    );
    expected.sort();
    let mut selected: Vec<String> = serde_json::from_value(shared["suites"].clone())?;
    selected.sort();
    ensure!(
        shared["coverage"] == "selected" && selected == expected,
        "shared AX changes lost focused coverage"
    );
    fs::remove_file(repo.join(fixture_source))?;
    let text_source = "crates/mcu-e2e/src/ax_text.rs";
    write(text_source)?;
    let text_plan = plan(
        "text-field checks select only ordinary consumers",
        &[],
        None,
    )?;
    let mut expected: Vec<String> = serde_json::from_value(baseline["suites"].clone())?;
    expected.extend(["rust-values", "rust-insert-text"].map(str::to_owned));
    expected.sort();
    let mut selected: Vec<String> = serde_json::from_value(text_plan["suites"].clone())?;
    selected.sort();
    ensure!(
        text_plan["coverage"] == "selected" && selected == expected,
        "incorrect text-field suite selection"
    );
    fs::remove_file(repo.join(text_source))?;
    let parked = plan(
        "parked text-selection command remains explicitly selectable",
        &["--suite", "rust-select-text"],
        None,
    )?;
    ensure!(
        parked["suites"] == json!(["rust-select-text"]),
        "lost parked selector"
    );

    let focused = plan(
        "one native AX suite without unrelated work",
        &["--suite", "rust-press"],
        None,
    )?;
    ensure!(
        focused["suites"] == json!(["rust-press"]),
        "explicit AX suite added unrelated checks"
    );

    for path in [
        "crates/mcu-e2e/src/ax_press.rs",
        "e2e/protocol.ts",
        "crates/mcu-dev/src/preparation_inputs.rs",
        "crates/mcu-engine/src/native_capture_confirmation_probe.inc.rs",
        "crates/mcu-substitution-guard/src/preferences.inc.rs",
    ] {
        write(path)?;
    }
    let known = plan("mixed known changes", &[], None)?;
    let mut expected: Vec<String> = serde_json::from_value(baseline["suites"].clone())?;
    expected.extend(
        [
            "rust-press",
            "protocol",
            "workflow-prepared",
            "rust-capture-confirmation",
            "rust-type-text-d3",
        ]
        .map(str::to_owned),
    );
    expected.sort();
    let mut actual: Vec<String> = serde_json::from_value(known["suites"].clone())?;
    actual.sort();
    ensure!(
        known["coverage"] == "selected" && actual == expected,
        "Unexpected mixed change coverage"
    );

    // Agents often commit a feature before asking the VM gate to select its suites.
    git(
        repo,
        &[
            "-c",
            "tag.gpgSign=true",
            "tag",
            "--no-sign",
            "-a",
            "fixture-base",
            "-m",
            "comparison baseline",
        ],
    )?;
    git(repo, &["add", "crates/mcu-e2e/src/ax_press.rs"])?;
    git(repo, &["commit", "-m", "Committed press fixture"])?;
    let working = plan("working tree excludes the committed edit", &[], None)?;
    ensure!(
        working.get("baseCommit").is_none()
            && !working["changed"]
                .as_array()
                .context("changed paths")?
                .contains(&json!("crates/mcu-e2e/src/ax_press.rs")),
        "Default planner included an already committed edit"
    );
    let anchored = plan(
        "committed and untracked edits against an annotated tag",
        &["--base", "fixture-base"],
        None,
    )?;
    let mut anchored_suites: Vec<String> = serde_json::from_value(anchored["suites"].clone())?;
    anchored_suites.sort();
    let resolved = Command::new("git")
        .current_dir(repo)
        .args(["rev-parse", "HEAD^"])
        .output()?;
    ensure!(
        resolved.status.success()
            && anchored["baseCommit"] == String::from_utf8(resolved.stdout)?.trim()
            && anchored["coverage"] == "selected"
            && anchored_suites == expected,
        "Commit baseline changed focused coverage or failed to record its exact hash"
    );
    plan(
        "unknown comparison base",
        &["--base", "no-such-fixture-ref"],
        Some("comparison base"),
    )?;
    plan(
        "comparison base must be a commit",
        &["--base", "HEAD:crates/mcu-e2e/src/ax_press.rs"],
        Some("comparison base"),
    )?;
    plan(
        "literal path suffix cannot make a tree a comparison commit",
        &["--base", "HEAD:literal"],
        Some("comparison base"),
    )?;
    plan(
        "duplicate base",
        &["--base", "HEAD", "--base", "HEAD"],
        Some("--base requires"),
    )?;
    plan(
        "missing base value",
        &["--base", "--all"],
        Some("--base requires"),
    )?;

    let original = "native/Shared.swift";
    let renamed = "docs/renamed\nsource.md";
    fs::create_dir(repo.join("docs"))?;
    git(repo, &["mv", original, renamed])?;
    let moved = plan("runtime source renamed into docs", &[], None)?;
    let paths = moved["changed"]
        .as_array()
        .context("Missing changed paths")?;
    ensure!(
        moved["coverage"] == "full-ordinary"
            && moved["suites"] == full["suites"]
            && [original, renamed]
                .iter()
                .all(|p| paths.contains(&json!(p))),
        "Rename lost coverage or a filename"
    );
    let anchored_move = plan(
        "base retains both sides of a staged rename",
        &["--base", "fixture-base"],
        None,
    )?;
    let changed = anchored_move["changed"]
        .as_array()
        .context("changed paths")?;
    ensure!(
        anchored_move["suites"] == full["suites"]
            && [original, renamed, "crates/mcu-e2e/src/ax_press.rs"]
                .iter()
                .all(|path| changed.contains(&json!(path))),
        "Mixed committed and staged paths lost full coverage"
    );
    let explicit_base = plan(
        "explicit selection retains base evidence",
        &["--base", "fixture-base", "--suite", "protocol"],
        None,
    )?;
    ensure!(
        explicit_base["baseCommit"] == anchored["baseCommit"]
            && explicit_base["suites"] == json!(["protocol"]),
        "Explicit selection or comparison baseline lost"
    );

    let focused = plan(
        "explicit overrides mixed changes",
        &[
            "--suite",
            "protocol",
            "--suite",
            "rust-press",
            "--suite",
            "protocol",
        ],
        None,
    )?;
    ensure!(
        focused["coverage"] == "selected" && focused["suites"] == json!(["protocol", "rust-press"]),
        "Unexpected focused suites"
    );
    git(repo, &["mv", renamed, original])?;

    let shared = "scripts/vm-unknown.ts";
    write(shared)?;
    ensure!(
        plan("unknown shared runner", &[], None)?["coverage"] == "full-ordinary",
        "Shared runner lost coverage"
    );
    fs::remove_file(repo.join(shared))?;
    write("e2e/rust-recording.ts")?;
    let parked = plan("parked suite change", &[], None)?;
    ensure!(
        !parked["suites"]
            .as_array()
            .context("Missing parked selection")?
            .contains(&json!("rust-recording")),
        "Parked suite selected implicitly"
    );
    // Run the real source gate on a minimal on-disk registry. A misspelled reference must
    // be caught before an agent gets a plan that would fail only after booting the guest.
    for dir in ["src", "e2e", "eval", "scripts"] {
        fs::create_dir_all(repo.join(dir))?;
    }
    let valid = json!({"commands":[["tiny","run-tiny"]],"aliases":{},"dependencies":{},
        "performance":[],"crateSuites":{},"guestTools":{}});
    for (label, key, value, diagnostic) in [
        ("valid registry", "aliases", json!({}), None),
        (
            "duplicate command",
            "commands",
            json!([["tiny", "run-tiny"], ["tiny", "other"]]),
            Some("duplicate VM suite tiny"),
        ),
        (
            "dangling dependency",
            "dependencies",
            json!({"tiny":["typo"]}),
            Some("unknown VM suite reference typo"),
        ),
        (
            "dangling alias",
            "aliases",
            json!({"tiny":"typo"}),
            Some("unknown VM suite reference typo"),
        ),
        (
            "alias loop",
            "aliases",
            json!({"tiny":"tiny"}),
            Some("invalid VM suite alias"),
        ),
        (
            "unknown crate coverage",
            "crateSuites",
            json!({"crate":["typo"]}),
            Some("unknown VM suite reference typo"),
        ),
    ] {
        let mut registry = valid.clone();
        registry[key] = value;
        fs::write(
            repo.join("scripts/vm-suites.json"),
            serde_json::to_vec(&registry)?,
        )?;
        let output = Command::new(&binary)
            .current_dir(repo)
            .arg("check-sources")
            .output()?;
        let error = String::from_utf8_lossy(&output.stderr);
        evidence.push(json!({"scenario":label,"exit":output.status.code(),"stderr":error}));
        match diagnostic {
            Some(message) => ensure!(
                !output.status.success() && error.contains(message),
                "{label}: {error}"
            ),
            None => ensure!(output.status.success(), "{label}: {error}"),
        }
    }
    Ok(())
}

pub fn run(root: &Path, artifact: &Path) -> Result<()> {
    ensure!(
        env::var("MACOS_COMPUTER_USE_E2E_VM").as_deref() == Ok("1"),
        "verify-plan is guest-only"
    );
    let vm = Command::new("/usr/sbin/sysctl")
        .args(["-n", "kern.hv_vmm_present"])
        .output()?;
    ensure!(
        vm.status.success() && vm.stdout.trim_ascii() == b"1",
        "verify-plan is guest-only"
    );
    let artifact = root.join(artifact);
    let dir = artifact.parent().context("Expected an evidence file")?;
    fs::create_dir_all(dir)?;
    let mut evidence = Vec::new();
    let result = scenarios(root, &mut evidence);
    let receipt = json!({"outcome": if result.is_ok() { "passed" } else { "failed" },
        "failure": result.as_ref().err().map(|err| format!("{err:#}")), "checks": evidence});
    let file = tempfile::NamedTempFile::new_in(dir)?;
    serde_json::to_writer_pretty(file.as_file(), &receipt)?;
    file.persist(&artifact)?;
    result
}
