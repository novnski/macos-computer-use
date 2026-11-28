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
                {
                    bail!("forbidden workspace dependency: {}", next.join(" -> "));
                }
                pending.push(next);
            }
        }
    }
    Ok(())
}

pub fn report(root: &Path) -> Result<Value> {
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
    let data: Metadata =
        serde_json::from_slice(&output.stdout).context("reading Cargo metadata")?;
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
    let mut graph = Graph::new();
    for package in packages {
        let deps = package
            .dependencies
            .iter()
            .filter(|d| d.kind.as_deref() != Some("dev"))
            .filter_map(|d| by_path.get(d.path.as_deref()?))
            .map(|name| (*name).clone())
            .collect();
        graph.insert(package.name.clone(), deps);
    }
    check(&graph)?;
    let mapped = super::selection::mapped_crates(root)?;
    for name in &mapped {
        ensure!(
            graph.contains_key(name),
            "verification registry names an unknown Cargo package: {name}"
        );
    }
    Ok(
        json!({"workspace":graph,"engineIndependent":ENGINE_INDEPENDENT,"developmentOnly":"mcu-dev","focusedVerificationCrates":mapped}),
    )
}
