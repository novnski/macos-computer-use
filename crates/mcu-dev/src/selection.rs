use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::ErrorKind;
use std::path::{Component, Path, PathBuf};
use std::process::Command;

use anyhow::{Context, Result, bail, ensure};
use serde::Deserialize;
use serde_json::{Value, json};

#[derive(Deserialize)]
struct Suite(String, String, #[serde(default)] Option<Exclusion>);

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum Exclusion {
    Explicit,
    Parked,
    Retained,
    Baseline,
}

#[derive(Deserialize)]
struct Registry {
    commands: Vec<Suite>,
    #[serde(rename = "crateSuites")]
    crate_suites: HashMap<String, Vec<String>>,
    aliases: HashMap<String, String>,
    #[serde(rename = "guestTools")]
    guest_tools: HashMap<String, Vec<String>>,
    performance: HashSet<String>,
    dependencies: HashMap<String, Vec<String>>,
}

#[derive(Deserialize)]
struct Manifest {
    scripts: Option<HashMap<String, String>>,
}

fn package_scripts(root: &Path) -> Result<HashMap<String, String>> {
    match fs::read(root.join("package.json")) {
        Ok(data) => {
            if let Some(scripts) = serde_json::from_slice::<Manifest>(&data)?.scripts {
                return Ok(scripts);
            }
        }
        Err(e) if e.kind() == ErrorKind::NotFound => {}
        Err(e) => return Err(e.into()),
    }
    // A synthetic guest repository can omit the manifest. Its suites are still
    // executed by the runner built from this checkout.
    serde_json::from_str::<Manifest>(include_str!("../../../package.json"))?
        .scripts
        .context("Runner package.json has no scripts")
}

fn changed_paths(root: &Path, base: &str) -> Result<Vec<String>> {
    let mut seen = HashSet::new();
    let mut paths = Vec::new();
    // Both names of a rename must contribute to impact, including a move into docs/.
    for args in [
        &["diff", "--no-renames", "--name-only", "-z", base, "--"][..],
        &["ls-files", "--others", "--exclude-standard", "-z"],
    ] {
        let output = Command::new("git")
            .env_remove("ANTHROPIC_API_KEY")
            .current_dir(root)
            .args(args)
            .output()?;
        ensure!(
            output.status.success(),
            "git {}: {}",
            args[0],
            String::from_utf8_lossy(&output.stderr).trim()
        );
        for path in std::str::from_utf8(&output.stdout)?.split_terminator('\0') {
            if seen.insert(path.to_owned()) {
                paths.push(path.to_owned());
            }
        }
    }
    Ok(paths)
}

fn add_suite(suites: &mut Vec<String>, name: &str) {
    if !suites.iter().any(|suite| suite == name) {
        suites.push(name.to_owned());
    }
}

impl Registry {
    fn parse(data: &[u8]) -> Result<Self> {
        let registry: Self = serde_json::from_slice(data).context("invalid VM suite registry")?;
        let mut commands = HashMap::new();
        for Suite(name, command, _) in &registry.commands {
            ensure!(
                !name.is_empty() && !command.trim().is_empty(),
                "empty VM suite name or command"
            );
            ensure!(
                commands.insert(name, command).is_none(),
                "duplicate VM suite {name}"
            );
        }
        let known = |name: &String| -> Result<()> {
            ensure!(
                commands.contains_key(name),
                "unknown VM suite reference {name}"
            );
            Ok(())
        };
        for (alias, canonical) in &registry.aliases {
            known(alias)?;
            known(canonical)?;
            ensure!(
                !registry.aliases.contains_key(canonical) && commands[alias] == commands[canonical],
                "invalid VM suite alias {alias} -> {canonical}"
            );
        }
        for name in registry.dependencies.keys().chain(&registry.performance) {
            known(name)?;
        }
        for names in registry
            .dependencies
            .values()
            .chain(registry.crate_suites.values())
            .chain(registry.guest_tools.values())
        {
            for name in names {
                known(name)?;
            }
        }
        Ok(registry)
    }

    fn add_explicit(&self, selected: &mut Vec<String>, name: &str) -> Result<()> {
        ensure!(
            self.commands.iter().any(|Suite(suite, _, _)| suite == name),
            "Unknown suite {name}"
        );
        add_suite(selected, name);
        Ok(())
    }

    fn deduplicate_aliases(&self, suites: &mut Vec<String>) {
        // Standalone aliases keep their receipt names. A batch gives the
        // canonical name precedence when both names select the same command.
        let redundant: HashSet<_> = self
            .aliases
            .iter()
            .filter(|(_, canonical)| suites.contains(canonical))
            .map(|(alias, _)| alias.as_str())
            .collect();
        suites.retain(|name| !redundant.contains(name.as_str()));
    }

    fn ordinary(&self) -> Vec<String> {
        let mut ordinary: Vec<_> = self
            .commands
            .iter()
            .filter(|Suite(_, _, category)| category.is_none())
            .map(|Suite(name, _, _)| name.clone())
            .collect();
        self.deduplicate_aliases(&mut ordinary);
        ordinary
    }

    fn entrypoints(
        &self,
        ordinary: &[String],
        scripts: &HashMap<String, String>,
    ) -> HashMap<String, Vec<String>> {
        let mut paths: HashMap<String, Vec<String>> = HashMap::new();
        for Suite(name, command, _) in &self.commands {
            if !ordinary.contains(name) {
                continue;
            }
            let words: Vec<_> = command.split_whitespace().collect();
            let mut commands = vec![command.as_str()];
            for words in words.windows(3) {
                if let ["bun", "run", alias] = words
                    && let Some(script) = scripts.get(*alias)
                {
                    commands.push(script);
                }
            }
            for path in commands
                .iter()
                .flat_map(|cmd| cmd.split_whitespace())
                .filter(|s| s.starts_with("e2e/"))
            {
                add_suite(paths.entry(path.to_owned()).or_default(), name);
            }
        }
        paths
    }

    fn expand(&self, suites: &mut Vec<String>) {
        let mut i = 0;
        while i < suites.len() {
            if let Some(dependencies) = self.dependencies.get(&suites[i]) {
                for dep in dependencies {
                    add_suite(suites, dep);
                }
            }
            i += 1;
        }
        self.deduplicate_aliases(suites);
        if let Some(index) = suites.iter().position(|s| s == "rust-action-perf-main") {
            let baseline = suites.remove(index);
            let candidate = suites
                .iter()
                .position(|s| s == "rust-action-perf")
                .unwrap_or(suites.len());
            suites.insert(candidate, baseline);
        }
    }
}

pub(super) fn print_suite_map(all: bool) -> Result<()> {
    let registry = Registry::parse(include_bytes!("../../../scripts/vm-suites.json"))?;
    let ordinary: HashSet<_> = registry.ordinary().into_iter().collect();
    for Suite(name, command, _) in &registry.commands {
        if all || ordinary.contains(name) {
            println!("{name}|{command}");
        }
    }
    Ok(())
}

pub(super) fn reporting_suites() -> Result<(HashMap<String, String>, Vec<String>)> {
    let registry = Registry::parse(include_bytes!("../../../scripts/vm-suites.json"))?;
    let ordinary = registry.ordinary();
    let commands = registry
        .commands
        .into_iter()
        .map(|Suite(name, command, _)| (name, command))
        .collect();
    Ok((commands, ordinary))
}

pub(super) fn mapped_crates(root: &Path) -> Result<Vec<String>> {
    let registry = Registry::parse(&fs::read(root.join("scripts/vm-suites.json"))?)?;
    let mut crates: Vec<_> = registry.crate_suites.into_keys().collect();
    crates.sort();
    Ok(crates)
}

/// The two public suites served by `crates/mcu-e2e/src/interface`: its root and shared
/// process helpers serve both, `refusals.rs` runs inside `cli-diagnostics`, and the installer
/// files and their frozen entry select only the installer suite. A new file there selects both.
fn interface_suites(path: &str) -> Option<&'static [&'static str]> {
    const BOTH: &[&str] = &["rust-distribution-installers", "cli-diagnostics"];
    match path {
        "crates/mcu-e2e/src/interface/refusals.rs" => Some(&["cli-diagnostics"]),
        "crates/mcu-e2e/src/interface/installers.rs" | "e2e/rust-distribution-installers.ts" => {
            Some(&["rust-distribution-installers"])
        }
        path if path.starts_with("crates/mcu-e2e/src/interface/installers/") => {
            Some(&["rust-distribution-installers"])
        }
        "crates/mcu-e2e/src/interface.rs" => Some(BOTH),
        path if path.starts_with("crates/mcu-e2e/src/interface/") => Some(BOTH),
        _ => None,
    }
}

/// The suites whose guest coverage exercises this path, when it is an isolated implementation.
fn implementation_suites(path: &str) -> Option<Vec<&'static str>> {
    interface_suites(path)
        .map(<[_]>::to_vec)
        .or_else(|| implementation_suite(path).map(|name| vec![name]))
}

// Only map isolated implementations to their real guest coverage. Shared engine,
// build and runner inputs fall through to the full ordinary matrix.
fn implementation_suite(path: &str) -> Option<&'static str> {
    match path {
        "crates/mcu-e2e/src/engine_lifecycle.rs" | "e2e/rust-engine-lifecycle.ts" => {
            Some("rust-engine-lifecycle")
        }
        path if path.starts_with("crates/mcu-e2e/src/engine_lifecycle/") => {
            Some("rust-engine-lifecycle")
        }
        "crates/mcu-e2e/src/drag_slider.rs" | "e2e/rust-drag-slider.ts" => Some("rust-drag-slider"),
        path if path.starts_with("crates/mcu-e2e/src/drag_slider/") => Some("rust-drag-slider"),
        "crates/mcu-e2e/src/observe.rs" | "e2e/rust-observe.ts" => Some("rust-observe"),
        path if path.starts_with("crates/mcu-e2e/src/observe/") => Some("rust-observe"),
        "crates/mcu-e2e/src/workflow_prepared.rs" | "e2e/workflow-prepared.ts" => {
            Some("workflow-prepared")
        }
        path if path.starts_with("crates/mcu-e2e/src/workflow_prepared/") => {
            Some("workflow-prepared")
        }
        "crates/mcu-e2e/src/workflow_coordinator.rs" | "e2e/vm-workflow.ts" => Some("vm-workflow"),
        path if path.starts_with("crates/mcu-e2e/src/workflow_coordinator/") => Some("vm-workflow"),
        "crates/mcu-e2e/src/workflow_maintenance.rs"
        | "e2e/workflow-maintenance.ts"
        | "e2e/workflow-maintenance-rescue.ts" => Some("workflow-maintenance"),
        path if path.starts_with("crates/mcu-e2e/src/workflow_maintenance/") => {
            Some("workflow-maintenance")
        }
        "crates/mcu-e2e/src/scroll_routing.rs" | "e2e/rust-scroll-routing.ts" => {
            Some("rust-scroll-routing")
        }
        path if path.starts_with("crates/mcu-e2e/src/scroll_routing/") => {
            Some("rust-scroll-routing")
        }
        "crates/mcu-e2e/src/vm_workflow_artifacts.rs" => Some("vm-workflow"),
        "crates/mcu-e2e/src/build_accounting.rs" => Some("build-accounting"),
        "crates/mcu-e2e/src/ax_preferences.rs" => Some("rust-blocklist"),
        "crates/mcu-e2e/src/ax_actions.rs" => Some("rust-actions"),
        "crates/mcu-e2e/src/ax_press.rs" => Some("rust-press"),
        "crates/mcu-e2e/src/ax_read_budget.rs" => Some("rust-read-budget"),
        "crates/mcu-e2e/src/retained.rs" => Some("retained-contracts"),
        "crates/mcu-e2e/src/operator_state.rs" => Some("rust-operator-state"),
        "crates/mcu-e2e/src/foreground_policy.rs" => Some("rust-foreground-policy"),
        "crates/mcu-e2e/src/foundation.rs" => Some("rust-foundation"),
        "crates/mcu-engine/src/native_capture_confirmation_probe.inc.rs" => {
            Some("rust-capture-confirmation")
        }
        "crates/mcu-substitution-guard/src/preferences.inc.rs" => Some("rust-type-text-d3"),
        "crates/mcu-dev/src/vm_lease.rs" | "crates/mcu-dev/src/vm_maintain.rs" => {
            Some("workflow-maintenance")
        }
        "crates/mcu-dev/src/vm_storage.rs" => Some("workflow-prepared"),
        "crates/mcu-dev/src/preparation_inputs.rs" | "crates/mcu-dev/src/vm_plan.rs" => {
            Some("workflow-prepared")
        }
        "crates/mcu-dev/src/guest_helper.rs" | "scripts/workflow-maintain.ts" => {
            Some("workflow-maintenance")
        }
        _ => None,
    }
}

pub(super) fn absolute_path(path: &str) -> Result<PathBuf> {
    // Resolve relative to the invoking operator, before the receipt exists on disk.
    let mut resolved = PathBuf::new();
    for part in std::env::current_dir()?.join(path).components() {
        match part {
            Component::ParentDir => {
                resolved.pop();
            }
            Component::CurDir => {}
            other => resolved.push(other),
        }
    }
    Ok(resolved)
}

pub fn select(root: &Path, args: &[String]) -> Result<Value> {
    let registry = Registry::parse(include_bytes!("../../../scripts/vm-suites.json"))?;
    let mut explicit = Vec::new();
    let mut prepared = None;
    let mut base = None;
    let mut full = false;
    let mut approved = false;
    let mut cap = None;
    let mut args = args.iter().map(String::as_str);
    while let Some(arg) = args.next() {
        match arg {
            "--plan" => {}
            "--all" => full = true,
            "--approved" => approved = true,
            "--base" => {
                let error = "--base requires one commit or reference";
                ensure!(base.is_none(), "{error}");
                let revision = args
                    .next()
                    .filter(|arg| !arg.is_empty() && !arg.starts_with('-'))
                    .context(error)?;
                base = Some(
                    super::provenance::comparison_commit(root, revision)
                        .with_context(|| format!("invalid comparison base {revision:?}"))?,
                );
            }
            "--prepared" => {
                let path = args
                    .next()
                    .filter(|s| !s.is_empty() && !s.starts_with("--"));
                let error = "--prepared requires one preparation receipt path";
                ensure!(prepared.is_none(), "{error}");
                prepared = Some(absolute_path(path.context(error)?)?);
            }
            "--suite" => {
                let name = args.next().unwrap_or("undefined");
                registry.add_explicit(&mut explicit, name)?;
            }
            "--crate" => {
                let name = args
                    .next()
                    .filter(|s| !s.is_empty() && !s.starts_with("--"))
                    .context("--crate requires a crate name")?;
                let suites = registry
                    .crate_suites
                    .get(name)
                    .with_context(|| format!("Unsupported crate {name}"))?;
                ensure!(
                    !suites.is_empty(),
                    "No verification suites configured for crate {name}"
                );
                for suite in suites {
                    registry.add_explicit(&mut explicit, suite)?;
                }
            }
            "--max-usd" => cap = args.next().and_then(|s| s.parse::<f64>().ok()),
            _ => bail!("Unknown verification option {arg}"),
        }
    }
    let approved_performance = approved && cap.is_some_and(|n| n.is_finite() && n > 0.0);
    let changed = changed_paths(root, base.as_deref().unwrap_or("HEAD"))?;
    let ordinary = registry.ordinary();
    let mut reasons = Vec::new();
    let mut suites = Vec::new();
    if explicit.is_empty() && !full {
        suites.extend(
            [
                "vm-workflow",
                "workflow-maintenance",
                "native",
                "rust-foundation",
            ]
            .map(str::to_owned),
        );
        let entrypoints = registry.entrypoints(&ordinary, &package_scripts(root)?);
        for path in &changed {
            if path == "README.md" || path.starts_with("docs/") {
                continue;
            }
            if path == "crates/mcu-dev/src/preparation.rs" {
                for suite in ["workflow-prepared", "native-distribution"] {
                    add_suite(&mut suites, suite);
                }
                continue;
            }
            let ax = match path.as_str() {
                "crates/mcu-e2e/src/ax_policy.rs" => Some(mcu_e2e::ax_suites::POLICY_SUITES),
                "crates/mcu-e2e/src/ax_notices.rs" => Some(mcu_e2e::ax_suites::NOTICE_SUITES),
                "crates/mcu-e2e/src/ax_text.rs" => Some(mcu_e2e::ax_suites::TEXT_SUITES),
                "crates/mcu-e2e/src/ax_fixture.rs"
                | "crates/mcu-e2e/src/ax_app.rs"
                | "crates/mcu-e2e/src/ax_suites.rs" => Some(mcu_e2e::ax_suites::SUITES),
                _ => None,
            };
            if path == "crates/mcu-e2e/src/operator_host.rs" {
                for name in [
                    "rust-operator-state",
                    "rust-foreground-policy",
                    "rust-drag-slider",
                    "rust-scroll-routing",
                ] {
                    add_suite(&mut suites, name);
                }
                continue;
            }
            if matches!(
                path.as_str(),
                "crates/mcu-e2e/src/ax_fixture.rs" | "crates/mcu-e2e/src/ax_app.rs"
            ) {
                add_suite(&mut suites, "rust-foreground-policy");
                add_suite(&mut suites, "rust-operator-state");
                add_suite(&mut suites, "rust-observe");
                add_suite(&mut suites, "rust-drag-slider");
                add_suite(&mut suites, "rust-scroll-routing");
            }
            if let Some(affected) = ax {
                for suite in affected
                    .iter()
                    .filter(|suite| ordinary.iter().any(|s| s == **suite))
                {
                    add_suite(&mut suites, suite);
                }
                continue;
            }
            if let Some(names) = implementation_suites(path)
                && names.iter().all(|name| ordinary.iter().any(|s| s == name))
            {
                for name in names {
                    add_suite(&mut suites, name);
                }
            } else if let Some(owners) = entrypoints.get(path) {
                for owner in owners {
                    add_suite(&mut suites, owner);
                }
            } else {
                full = true;
                reasons.push(format!(
                    "Broad/unknown change requires full ordinary coverage: {path}"
                ));
            }
        }
    }
    if full {
        suites = ordinary;
    }
    for name in explicit {
        add_suite(&mut suites, &name);
    }
    registry.expand(&mut suites);
    ensure!(
        approved_performance || !suites.iter().any(|s| registry.performance.contains(s)),
        "Performance suites require explicit approval and cost cap (--approved --max-usd)"
    );
    let mut plan = json!({
        "version": 1,
        "coverage": if full { "full-ordinary" } else { "selected" },
        "suites": suites, "changed": changed, "reasons": reasons,
        "approvedPerformance": approved_performance,
        "costCapUsd": cap.filter(|n| n.is_finite() && *n != 0.0),
    });
    if let Some(commit) = base {
        plan["baseCommit"] = json!(commit);
    }
    if let Some(path) = prepared {
        plan["preparedReceipt"] = json!(path);
    }
    Ok(plan)
}
