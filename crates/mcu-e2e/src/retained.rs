//! Report the scope and outstanding coverage of retained contracts. Runtime behavior is
//! proven by the mapped production suites; this suite validates the mapping itself.
use crate::guest;
use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{collections::BTreeMap, env, fs, path::Path};

const SUITE: &str = "retained-contracts";
const NOTE: &str = "A mapped suite must also pass its real production E2E in the same release matrix; this registry is not runtime proof";

#[derive(Deserialize)]
struct Inventory {
    version: u32,
    coverage: Vec<Coverage>,
    scope: Value,
}

#[derive(Deserialize, Serialize)]
struct Coverage {
    legacy: String,
    production: Vec<String>,
    contracts: Vec<String>,
    pending: Vec<String>,
    #[serde(flatten)]
    extra: BTreeMap<String, Value>,
}

pub fn run(root: &Path, args: &[String]) -> Result<u8> {
    guest::require_vm(SUITE)?;
    let runtime = env::var_os("MACOS_COMPUTER_USE_E2E_RUNTIME").unwrap_or_else(|| "rust".into());
    ensure!(
        runtime == "rust",
        "retained-contracts requires the Rust runtime"
    );
    let directory = guest::artifact_dir(root, SUITE)?;
    let inventory: Inventory = serde_json::from_slice(&fs::read(
        root.join("contracts/verification/retained-suites.json"),
    )?)?;
    ensure!(
        inventory.version == 1 && !inventory.coverage.is_empty() && inventory.scope.is_object(),
        "invalid retained contract inventory"
    );
    let only = match args {
        [] => None,
        [flag, name]
            if flag == "--only"
                && !name.is_empty()
                && inventory.coverage.iter().any(|r| r.legacy == *name) =>
        {
            Some(name)
        }
        _ => anyhow::bail!("usage: mcu-dev e2e retained-contracts [--only SUITE]"),
    };
    let registry: Value = serde_json::from_slice(&fs::read(root.join("scripts/vm-suites.json"))?)?;
    let mut commands = BTreeMap::new();
    for row in registry["commands"]
        .as_array()
        .context("missing suite commands")?
    {
        commands.insert(
            row[0].as_str().context("invalid suite name")?,
            row[1].as_str().context("invalid suite command")?,
        );
    }
    let mut rows = Vec::new();
    let mut pending = Vec::new();
    let mut missing = false;
    for contract in inventory
        .coverage
        .iter()
        .filter(|row| only.is_none_or(|name| name == &row.legacy))
    {
        let absent = contract
            .production
            .iter()
            .filter(|name| commands.get(name.as_str()).is_none_or(|cmd| cmd.is_empty()))
            .collect::<Vec<_>>();
        missing |= !absent.is_empty();
        pending.extend(
            contract
                .pending
                .iter()
                .map(|p| json!({"legacy":contract.legacy,"contract":p})),
        );
        let mut row = serde_json::to_value(contract)?;
        row["missingProductionSuites"] = json!(absent);
        rows.push(row);
    }
    let (outcome, code) = if missing {
        ("failed", 1)
    } else if !pending.is_empty() {
        ("blocked", 2)
    } else {
        ("passed", 0)
    };
    let count = pending.len();
    let path = guest::publish(
        &directory,
        &json!({"outcome":outcome,"runtime":"rust","scope":inventory.scope,"rows":rows,"pending":pending,"note":NOTE}),
    )?;
    println!(
        "{}",
        json!({"outcome":outcome,"pending":count,"artifact":path})
    );
    Ok(code)
}
