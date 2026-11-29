//! Inspect Cargo's actual workspace graph. Paths resolve local package renames and target-specific
//! dependencies. Dev-only edges are excluded from the build graph.
use anyhow::{Context, Result, bail, ensure};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, BTreeSet},
    path::{Path, PathBuf},
    process::Command,
};

#[derive(Deserialize)]
struct Metadata {
    packages: Vec<Package>,
    workspace_members: BTreeSet<String>,
}

#[derive(Deserialize)]
struct Package {
    id: String,
    name: String,
    manifest_path: PathBuf,
    dependencies: Vec<Dependency>,
    targets: Vec<CargoTarget>,
}

#[derive(Deserialize)]
struct CargoTarget {
    kind: Vec<String>,
    name: String,
    src_path: PathBuf,
}

#[derive(Deserialize)]
struct Dependency {
    kind: Option<String>,
    path: Option<PathBuf>,
}

// These components must be independently usable without linking the native engine.
const ENGINE_INDEPENDENT: &[&str] = &[
    "mcu-dev",
    "mcu-gateway",
    "mcu-image",
    "mcu-protocol",
    "mcu-scripts",
    "mcu-substitution-guard",
    "mcu-telemetry",
    "mcu-tool-schema",
];

type Graph = BTreeMap<String, BTreeSet<String>>;

fn check(graph: &Graph) -> Result<()> {
    for name in ENGINE_INDEPENDENT.iter().copied().chain(["mcu-engine"]) {
        ensure!(
            graph.contains_key(name),
            "missing architecture boundary package {name}"
        );
    }
    for root in graph.keys() {
        let mut visited = BTreeSet::new();
        let mut pending = vec![vec![root.as_str()]];
        while let Some(path) = pending.pop() {
            let from = path.last().context("missing dependency path")?;
            if !visited.insert(*from) {
                continue;
            }
            for dep in &graph[*from] {
                let mut next = path.clone();
                next.push(dep);
                if dep == root
                    || (dep == "mcu-engine" && ENGINE_INDEPENDENT.contains(&root.as_str()))
                    || (dep == "mcu-dev" && root != "mcu-dev")
                    || (dep == "mcu-e2e" && root != "mcu-dev")
                    || (root == "mcu-e2e" && dep == "mcu-engine")
                {
                    bail!("forbidden workspace dependency: {}", next.join(" -> "));
                }
                pending.push(next);
            }
        }
    }
    Ok(())
}

pub fn report(root: &Path, modules: bool, check_modules: bool) -> Result<Value> {
    let output = Command::new("python3")
        .current_dir(root)
        .args([
            "scripts/cargo.py",
            "metadata",
            "--locked",
            "--no-deps",
            "--format-version",
            "1",
        ])
        .output()
        .context("running guarded Cargo metadata")?;
    ensure!(
        output.status.success(),
        "Cargo metadata failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    let mut bytes = output.stdout.as_slice();
    // Historical guard versions wrote these progress lines before Cargo's JSON on stdout.
    while bytes.starts_with(b"Using huacnlee/cargo; shared store: ")
        || bytes.starts_with(b"Build queued behind ")
    {
        let end = bytes
            .iter()
            .position(|b| *b == b'\n')
            .context("missing metadata after guard progress")?;
        bytes = &bytes[end + 1..];
    }
    let data: Metadata = serde_json::from_slice(bytes).context("reading Cargo metadata")?;
    let packages: Vec<_> = data
        .packages
        .iter()
        .filter(|p| data.workspace_members.contains(&p.id))
        .collect();
    let mut by_path = BTreeMap::new();
    for package in &packages {
        by_path.insert(
            package
                .manifest_path
                .parent()
                .context("missing package directory")?,
            &package.name,
        );
    }
    let mut targets = Vec::new();
    let mut graph = Graph::new();
    for package in packages {
        for target in &package.targets {
            targets.push((
                format!("{}:{}:{}", package.name, target.kind.join("+"), target.name),
                target.src_path.clone(),
            ));
        }
        let deps = package
            .dependencies
            .iter()
            .filter(|d| d.kind.as_deref() != Some("dev"))
            .filter_map(|d| by_path.get(d.path.as_deref()?))
            .map(|name| (*name).clone())
            .collect();
        graph.insert(package.name.clone(), deps);
    }
    let checked = check(&graph);
    let package_violation = checked.as_ref().err().map(ToString::to_string);
    if check_modules || !modules {
        checked?;
    }
    let mapped = super::selection::mapped_crates(root)?;
    for name in &mapped {
        ensure!(
            graph.contains_key(name),
            "verification registry names an unknown Cargo package: {name}"
        );
    }
    let mut result = json!({"workspace":graph,"engineIndependent":ENGINE_INDEPENDENT,"developmentOnly":"mcu-dev","focusedVerificationCrates":mapped});
    if let Some(problem) = package_violation {
        result["packageViolation"] = json!(problem);
    }
    if modules {
        result["modules"] = super::module_graph::report(root, &targets, check_modules)?;
    }
    Ok(result)
}
