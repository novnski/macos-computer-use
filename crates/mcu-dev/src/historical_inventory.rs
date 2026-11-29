//! Read-only declarations found in signed predecessor archives.
use anyhow::Result;
use serde_json::Value;
use std::{collections::BTreeSet, fs, path::Path};

pub(super) const HOST: &str = "Contents/MacOS/mcu-browser-host";
const EXT: &str = "Contents/Resources/mcp/extension/";
pub(super) fn role(path: &str) -> Option<&'static str> {
    if path == HOST {
        Some("browser-host")
    } else if path.starts_with(EXT) {
        Some("extension")
    } else if path.starts_with("Contents/Resources/mcp/skills/") {
        Some("skill")
    } else {
        None
    }
}
pub(super) fn check(
    app: &Path,
    declared: &BTreeSet<&str>,
    problems: &mut Vec<String>,
) -> Result<()> {
    for name in [
        HOST,
        "Contents/Resources/mcp/extension/manifest.json",
        "Contents/Resources/mcp/extension/setup.html",
    ] {
        if !declared.contains(name) {
            problems.push(format!("missing required {name}"));
        }
    }
    let dir = app.join(EXT);
    let manifest = dir.join("manifest.json");
    if !manifest.try_exists()? {
        return Ok(());
    }
    let data: Value = serde_json::from_slice(&fs::read(manifest)?)?;
    let mut named: Vec<String> = ["/background/service_worker", "/action/default_popup"]
        .iter()
        .filter_map(|key| data.pointer(key)?.as_str().map(str::to_owned))
        .collect();
    for key in ["/action/default_icon", "/icons"] {
        if let Some(icons) = data.pointer(key) {
            let names: Vec<&Value> = match icons {
                Value::String(_) => vec![icons],
                Value::Object(map) => map.values().collect(),
                Value::Array(items) => items.iter().collect(),
                _ => anyhow::bail!("invalid archived icon declaration {key}"),
            };
            for name in names {
                named.push(
                    name.as_str()
                        .ok_or_else(|| anyhow::anyhow!("invalid archived icon path {key}"))?
                        .to_owned(),
                );
            }
        }
    }
    let html = dir.join("setup.html");
    if html.try_exists()? {
        let attrs = regex::Regex::new(r#"\b(?:src|href)="([^":#]+)""#)?;
        named.extend(
            attrs
                .captures_iter(&fs::read_to_string(html)?)
                .map(|c| c[1].to_owned()),
        );
    }
    for name in named {
        if !declared.contains(format!("{EXT}{name}").as_str()) {
            problems.push(format!("missing extension declaration {name}"));
        }
    }
    Ok(())
}
