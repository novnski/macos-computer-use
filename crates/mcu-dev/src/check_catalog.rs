//! Measure the packaged native server. Expected names and contracts come from the
//! independently captured, checksummed public catalog and reviewed release changes.
use std::{
    collections::BTreeSet,
    env, fs,
    path::{Path, PathBuf},
    process::{Command, Output},
};

use anyhow::{Context, Result, ensure};
use serde::Deserialize;
use serde_json::{Value, json};

use crate::provenance::sha256;

#[derive(Deserialize)]
struct Chunk {
    name: String,
    sha256: String,
}
#[derive(Deserialize)]
struct Baseline {
    chunks: Vec<Chunk>,
    #[serde(rename = "catalogSha256")]
    digest: String,
    profiles: Profiles,
}
#[derive(Deserialize)]
struct Profiles {
    core: Vec<String>,
}

fn baseline(root: &Path) -> Result<(Vec<Value>, BTreeSet<String>)> {
    let directory = root.join("e2e/fixtures/public-catalog");
    let manifest: Baseline = serde_json::from_slice(&fs::read(directory.join("manifest.json"))?)?;
    let mut parts = Vec::new();
    for chunk in manifest.chunks {
        let content = fs::read_to_string(directory.join(&chunk.name))?;
        ensure!(
            sha256(content.as_bytes()) == chunk.sha256,
            "Immutable catalog chunk changed: {}",
            chunk.name
        );
        let rows = content
            .trim()
            .strip_prefix('[')
            .and_then(|s| s.strip_suffix(']'))
            .context("Expected an array in catalog chunk")?;
        parts.push(rows.to_owned());
    }
    let json = format!("[{}]", parts.join(","));
    ensure!(
        sha256(json.as_bytes()) == manifest.digest,
        "Immutable catalog hash changed"
    );
    let rows: Vec<Value> = serde_json::from_str(&json)?;
    ensure!(rows.len() == 42, "Unexpected legacy catalog size");
    let core = manifest
        .profiles
        .core
        .into_iter()
        .filter(|s| s != "js" && s != "js_reset")
        .collect();
    Ok((rows, core))
}

fn name(tool: &Value) -> Result<&str> {
    tool["name"].as_str().context("Missing tool name")
}

fn release_contracts(rows: Vec<Value>) -> Result<Vec<Value>> {
    let mut result = Vec::new();
    for mut row in rows {
        match name(&row)? {
            "js" | "js_reset" | "macos_agent_desk" => continue,
            "macos_script" => {
                row["inputSchema"]["properties"]["language"]["enum"] = json!(["applescript"])
            }
            "macos_start_app" => {
                row["inputSchema"]["properties"]["onAgentDesk"]["description"] = json!(
                    "Unavailable in this release. Setting true refuses before launching the app."
                )
            }
            "macos_screenshot" => {
                row["inputSchema"]["properties"]["displayId"]["description"] =
                    json!("A display (macos_layout) instead of app.")
            }
            _ => {}
        }
        row.as_object_mut()
            .context("Invalid catalog row")?
            .retain(|k, _| {
                matches!(
                    k.as_str(),
                    "name" | "inputSchema" | "outputSchema" | "annotations"
                )
            });
        result.push(row);
    }
    ensure!(result.len() == 39, "Unexpected native release catalog size");
    Ok(result)
}

pub fn expected(root: &Path) -> Result<Vec<Value>> {
    release_contracts(baseline(root)?.0)
}

fn server(root: &Path) -> Result<PathBuf> {
    let app = env::var_os("MACOS_COMPUTER_USE_APP_PATH")
        .map(PathBuf::from)
        .unwrap_or_else(|| root.join("build/macOS Computer Use Worker.app"));
    let manifest: Value = serde_json::from_slice(&fs::read(
        app.join("Contents/Resources/rust-build-manifest.json"),
    )?)?;
    ensure!(
        manifest["runtime"] == "rust"
            && manifest["buildId"].as_str().is_some_and(|s| !s.is_empty()),
        "Invalid Rust product manifest"
    );
    let path = "Contents/MacOS/mcu-server";
    let product = manifest["products"]
        .as_array()
        .context("Missing manifest products")?
        .iter()
        .find(|x| x["path"] == path)
        .context("Missing packaged server receipt")?;
    let binary = app.join(path);
    ensure!(
        product["sha256"] == sha256(&fs::read(&binary)?),
        "Packaged server does not match its SHA256 receipt"
    );
    Ok(binary)
}

fn catalog(binary: &Path, profile: &str, args: &[&str]) -> Result<Output> {
    let mut command = Command::new(binary);
    command
        .env_clear()
        .args(["--catalog", "--client", "tool-budget"])
        .args(args);
    if profile != "default" {
        command.env("MACOS_COMPUTER_USE_TOOL_PROFILE", profile);
    }
    Ok(command.output()?)
}

pub fn run(root: &Path, report: bool) -> Result<()> {
    let binary = server(root)?;
    let (rows, core) = baseline(root)?;
    let full = release_contracts(rows)?;
    let all_names = full
        .iter()
        .map(|v| Ok(name(v)?.to_owned()))
        .collect::<Result<BTreeSet<_>>>()?;
    ensure!(
        core.len() == 16 && all_names.len() == 39,
        "Unexpected public tool names"
    );
    for (profile, names, cap) in [
        ("default", &core, 10_000),
        ("core", &core, 10_000),
        ("full", &all_names, 95_000),
    ] {
        let output = catalog(&binary, profile, &[])?;
        ensure!(
            output.status.success(),
            "{profile} catalog: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        let document: Value = serde_json::from_slice(&output.stdout)?;
        let instructions = document["instructions"]
            .as_str()
            .context("Missing server instructions")?;
        let tools = document["tools"]
            .as_array()
            .context("Missing tools array")?;
        let published = tools
            .iter()
            .map(|v| Ok(name(v)?.to_owned()))
            .collect::<Result<BTreeSet<_>>>()?;
        ensure!(
            &published == names && tools.len() == names.len(),
            "{profile}: unexpected published tools: {published:?}"
        );
        let bytes = serde_json::to_vec(tools)?.len() + instructions.len();
        ensure!(bytes <= cap, "{profile}: {bytes} bytes exceeds {cap}");
        println!(
            "{profile}: {} tools, {bytes} bytes with instructions (cap {cap})",
            tools.len()
        );
        for tool in tools {
            let tool_name = name(tool)?;
            let size = serde_json::to_vec(tool)?.len();
            if report {
                println!("  {tool_name}: {size} bytes");
            }
            if profile == "full" {
                let limit = match tool_name {
                    "macos_batch" => 7000,
                    "macos_teach" => 6500,
                    "macos_wait" => 5000,
                    _ => 4000,
                };
                ensure!(size <= limit, "{tool_name}: {size} bytes exceeds {limit}");
                let contract = full
                    .iter()
                    .find(|v| v["name"] == tool_name)
                    .context("Missing expected contract")?;
                for field in ["inputSchema", "annotations", "outputSchema"] {
                    ensure!(
                        tool.get(field) == contract.get(field),
                        "{tool_name}: {field} differs from the release contract"
                    );
                }
            } else {
                ensure!(
                    tool.get("outputSchema").is_none(),
                    "{profile}: {tool_name} must use a slim definition"
                );
            }
        }
    }
    for (profile, args, reason) in [
        ("js-only", &[][..], "js-only is unavailable"),
        (
            "full",
            &["--documentation"][..],
            "--documentation is no longer supported",
        ),
    ] {
        let output = catalog(&binary, profile, args)?;
        ensure!(
            output.status.code() == Some(78)
                && String::from_utf8_lossy(&output.stderr).contains(reason),
            "Removed catalog option did not refuse: {profile} {args:?}"
        );
    }
    Ok(())
}
