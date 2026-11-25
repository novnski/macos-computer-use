//! Generate the native set-value/v1 artifacts from the promoted Tool record.
use std::{collections::HashSet, fs, io::Write, os::unix::fs::PermissionsExt, path::Path};

use super::provenance::sha256;
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Map, Value, json};

const SOURCE: &str = "contracts/operations/set-value.v1.json";
const GENERATOR: &str = "crates/mcu-dev/src/contract.rs";
const MAX_SAFE_INTEGER: u64 = (1 << 53) - 1;

fn object<'a>(value: &'a Value, label: &str) -> Result<&'a Map<String, Value>> {
    value
        .as_object()
        .with_context(|| format!("{label} must be an object"))
}

fn only_keys(object: &Map<String, Value>, allowed: &[&str], label: &str) -> Result<()> {
    for key in object.keys() {
        ensure!(
            allowed.contains(&key.as_str()),
            "{label}: unsupported {key}"
        );
    }
    Ok(())
}

fn length(value: &Value) -> Option<u64> {
    let n = value.as_f64()?;
    (n.fract() == 0.0 && (0.0..=MAX_SAFE_INTEGER as f64).contains(&n)).then_some(n as u64)
}

// Match the JSON types used by the original JavaScript enum and const checks.
fn value_type(value: &Value) -> &str {
    match value {
        Value::String(_) => "string",
        Value::Bool(_) => "boolean",
        Value::Number(_) => "number",
        _ => "object",
    }
}

fn schema(value: &Value, label: &str) -> Result<()> {
    let row = object(value, label)?;
    only_keys(
        row,
        &[
            "$schema",
            "type",
            "properties",
            "required",
            "additionalProperties",
            "propertyNames",
            "minLength",
            "maxLength",
            "description",
            "const",
            "enum",
        ],
        label,
    )?;
    let kind = value["type"].as_str();
    ensure!(
        !row.contains_key("type")
            || matches!(kind, Some("object" | "string" | "number" | "boolean")),
        "{label}: unsupported schema type"
    );
    if let Some(required) = row.get("required") {
        let mut seen = HashSet::new();
        ensure!(
            required.as_array().is_some_and(|keys| keys
                .iter()
                .all(|key| key.as_str().is_some_and(|name| seen.insert(name)))),
            "{label}: invalid required fields"
        );
    }
    if let Some(variants) = row.get("enum") {
        ensure!(
            variants.as_array().is_some_and(|items| !items.is_empty()
                && items.iter().all(|item| Some(value_type(item)) == kind)),
            "{label}: unsupported enum"
        );
    }
    if let Some(fixed) = row.get("const") {
        ensure!(
            Some(value_type(fixed)) == kind,
            "{label}: unsupported const"
        );
    }
    if let Some(properties) = row.get("properties") {
        ensure!(
            kind == Some("object"),
            "{label}: properties require object type"
        );
        for (name, child) in object(properties, label)? {
            schema(child, &format!("{label}.{name}"))?;
        }
    }
    for key in ["additionalProperties", "propertyNames"] {
        if let Some(child) = row.get(key).filter(|v| !v.is_boolean()) {
            schema(child, &format!("{label}.{key}"))?;
        }
    }
    for key in ["minLength", "maxLength"] {
        if let Some(bound) = row.get(key) {
            ensure!(
                kind == Some("string") && length(bound).is_some(),
                "{label}: invalid {key}"
            );
        }
    }
    Ok(())
}

// Object.fromEntries and JSON.stringify emit array-index keys first, followed by the
// generator's UTF-16 lexical order. Arrays retain their declared order.
fn stable_json(value: &Value) -> String {
    match value {
        Value::Object(map) => {
            let index = |key: &str| {
                key.parse::<u32>()
                    .ok()
                    .filter(|n| n.to_string() == key)
                    .unwrap_or(u32::MAX)
            };
            let mut entries: Vec<_> = map.iter().collect();
            entries.sort_unstable_by(|(a, _), (b, _)| {
                index(a)
                    .cmp(&index(b))
                    .then_with(|| a.encode_utf16().cmp(b.encode_utf16()))
            });
            let fields = entries
                .into_iter()
                .map(|(key, child)| format!("{}:{}", json!(key), stable_json(child)))
                .collect::<Vec<_>>();
            format!("{{{}}}", fields.join(","))
        }
        Value::Array(items) => format!(
            "[{}]",
            items.iter().map(stable_json).collect::<Vec<_>>().join(",")
        ),
        _ => value.to_string(),
    }
}

fn render(tool: &Value, header: &str) -> Result<[(&'static str, String); 2]> {
    only_keys(
        object(tool, "Tool")?,
        &[
            "name",
            "title",
            "description",
            "inputSchema",
            "outputSchema",
            "annotations",
        ],
        "Tool",
    )?;
    ensure!(
        tool["name"] == "macos_set_value",
        "expected exactly macos_set_value v1"
    );
    let input = &tool["inputSchema"];
    schema(input, "inputSchema")?;
    schema(&tool["outputSchema"], "outputSchema")?;
    ensure!(
        input["type"] == "object" && input.get("additionalProperties").is_none(),
        "preserve set-value object stripping"
    );
    let properties = object(&input["properties"], "properties")?;
    only_keys(
        properties,
        &[
            "observationId",
            "elementId",
            "text",
            "expect",
            "settleMs",
            "effect",
            "summary",
        ],
        "properties",
    )?;
    let required = input["required"]
        .as_array()
        .context("missing required core fields")?;
    let mut names = required
        .iter()
        .filter_map(Value::as_str)
        .collect::<Vec<_>>();
    names.sort_unstable();
    ensure!(
        names == ["elementId", "observationId", "text"],
        "the pilot supports exactly three required core fields"
    );
    let mut declaration = String::new();
    for wire in required.iter().filter_map(Value::as_str) {
        let field = &input["properties"][wire];
        only_keys(
            object(field, wire)?,
            &["type", "minLength", "maxLength", "description"],
            wire,
        )?;
        ensure!(
            field["type"] == "string",
            "{wire}: only required non-null strings are supported"
        );
        ensure!(
            length(&field["minLength"]).unwrap_or(0)
                <= length(&field["maxLength"]).unwrap_or(MAX_SAFE_INTEGER),
            "{wire}: inverted string bounds"
        );
        let rust = match wire {
            "elementId" => "element_id",
            "observationId" => "observation_id",
            _ => "text",
        };
        declaration.push_str(&format!(
            "    #[serde(rename = \"{wire}\")]\n    pub {rust}: String,\n"
        ));
    }
    let max_text = length(&input["properties"]["text"]["maxLength"])
        .filter(|n| *n > 0)
        .context("text requires a positive maximum length")?;
    let engine = format!(
        "{header}
pub const SET_VALUE_TEXT_MAX_LENGTH: usize = {max_text};

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct SetValueOptions {{
{declaration}}}
"
    );
    Ok([
        ("crates/mcu-engine/src/set_value_contract.inc.rs", engine),
        (
            "crates/mcu-server/src/set-value-tool.generated.json",
            format!("{}\n", stable_json(tool)),
        ),
    ])
}

pub fn run(root: &Path, write: bool) -> Result<()> {
    let source = fs::read(root.join(SOURCE)).context(SOURCE)?;
    let source_sha = sha256(&source);
    let generator = include_bytes!("contract.rs");
    ensure!(
        fs::read(root.join(GENERATOR))
            .context(GENERATOR)?
            .as_slice()
            == generator.as_slice(),
        "the compiled contract generator differs from the checkout; rebuild mcu-dev"
    );
    let generator_sha = sha256(generator);
    let header = format!(
        "// @generated by {GENERATOR}; do not edit.\n// Contract: set-value/v1; source: {SOURCE}\n// Source SHA256: {source_sha}\n// Generator SHA256: {generator_sha}\n"
    );
    let tool = serde_json::from_slice(&source).context(SOURCE)?;
    let outputs = render(&tool, &header)?;
    let mut drift = Vec::new();
    let mut receipts = Vec::new();
    for (path, content) in outputs {
        receipts.push(json!({"path": path, "sha256": sha256(content.as_bytes())}));
        let dest = root.join(path);
        match fs::read(&dest) {
            Ok(prior) if prior == content.as_bytes() => continue,
            Err(error) if error.kind() != std::io::ErrorKind::NotFound => {
                return Err(error).context(path);
            }
            _ => {}
        }
        drift.push(path);
        if write {
            let dir = dest
                .parent()
                .context("generated output has no parent directory")?;
            fs::create_dir_all(dir).with_context(|| dir.display().to_string())?;
            let mut pending = tempfile::Builder::new()
                .permissions(fs::Permissions::from_mode(0o666))
                .tempfile_in(dir)?;
            pending.write_all(content.as_bytes())?;
            pending
                .persist(&dest)
                .with_context(|| format!("replace {path}"))?;
        }
    }
    println!(
        "{}",
        json!({"mode": if write { "--write" } else { "--check" },
        "source": SOURCE, "sourceSha256": source_sha, "generatorSha256": generator_sha,
        "drift": drift, "outputs": receipts})
    );
    if !write && !drift.is_empty() {
        bail!("generated contract drift in {}", drift.join(", "));
    }
    Ok(())
}
