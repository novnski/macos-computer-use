use crate::config_json::{parse_jsonc, set_json};
use crate::{
    Failure, Result,
    arguments::Arguments,
    runtime::{self, home},
};
use serde_json::{Value, json};
use std::{
    env, fs,
    path::{Path, PathBuf},
};
use toml_edit::{DocumentMut, Item, Table, value};

fn override_dir(key: &str, fallback: PathBuf) -> PathBuf {
    env::var_os(key).map(PathBuf::from).unwrap_or(fallback)
}
pub fn client_path(client: &str) -> Result<PathBuf> {
    Ok(match client {
        "claude" => override_dir("CLAUDE_CONFIG_DIR", home()).join(".claude.json"),
        "claude-desktop" => {
            home().join("Library/Application Support/Claude/claude_desktop_config.json")
        }
        "codex" => override_dir("CODEX_HOME", home().join(".codex")).join("config.toml"),
        "cursor" => home().join(".cursor/mcp.json"),
        "gemini" => home().join(".gemini/settings.json"),
        "opencode" => {
            let dir = override_dir("XDG_CONFIG_HOME", home().join(".config")).join("opencode");
            if !dir.join("opencode.json").exists() && dir.join("opencode.jsonc").exists() {
                dir.join("opencode.jsonc")
            } else {
                dir.join("opencode.json")
            }
        }
        "vscode" => home().join("Library/Application Support/Code/User/mcp.json"),
        _ => return Err(Failure::usage("Unknown MCP client")),
    })
}
/// Read-only: whether this server is in the client's config. `None` means the file is absent or
/// can't be parsed, which doctor reports as unknown. No value from the file is returned.
pub fn client_registered(client: &str) -> Option<bool> {
    const NAME: &str = "macos-computer-use";
    let text = fs::read_to_string(client_path(client).ok()?).ok()?;
    if client == "codex" {
        let document = text.parse::<DocumentMut>().ok()?;
        return Some(
            document
                .get("mcp_servers")
                .and_then(|servers| servers.get(NAME))
                .is_some(),
        );
    }
    let document = parse_jsonc(&text).ok()?;
    let key = match client {
        "opencode" => "mcp",
        "vscode" => "servers",
        _ => "mcpServers",
    };
    Some(document[key][NAME].is_object())
}
pub fn write_config(
    path: &Path,
    old: Option<&[u8]>,
    new: &[u8],
    dry_run: bool,
) -> Result<Option<PathBuf>> {
    if dry_run || old == Some(new) {
        return Ok(None);
    }
    let resolved = if fs::symlink_metadata(path).is_ok() {
        path.canonicalize()?
    } else {
        path.to_path_buf()
    };
    let parent = resolved
        .parent()
        .ok_or_else(|| Failure::usage("Configuration path has no parent"))?;
    fs::create_dir_all(parent)?;
    let current = fs::read(&resolved).ok();
    if current.as_deref() != old {
        return Err(Failure::new(
            "config_changed",
            "Configuration changed while planning; no write performed",
            1,
        ));
    }
    let backup = if let Some(bytes) = old {
        let backup = PathBuf::from(format!(
            "{}.mcu-backup-{}",
            resolved.display(),
            uuid::Uuid::new_v4()
        ));
        runtime::atomic_file(&backup, bytes, false)?;
        Some(backup)
    } else {
        None
    };
    runtime::atomic_file(&resolved, new, old.is_some())?;
    Ok(backup)
}

pub fn client(args: &Arguments) -> Result<Value> {
    let client = &args.positional[0];
    let path = client_path(client)?;
    let name = args.text("name").unwrap_or("macos-computer-use");
    if name.is_empty()
        || name.len() > 128
        || !name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || "_-".contains(c))
    {
        return Err(Failure::usage(
            "--name must contain letters, digits, _ or -",
        ));
    }
    let command = runtime::durable_executable(env::current_exe()?.canonicalize()?)?;
    let mode = if args.flag("gateway") {
        "gateway"
    } else {
        "mcp"
    };
    runtime::sibling(if args.flag("gateway") {
        "mcu-gateway"
    } else {
        "mcu-server"
    })?;
    let old = match fs::read(&path) {
        Ok(bytes) => Some(bytes),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
        Err(error) => return Err(error.into()),
    };
    let text = std::str::from_utf8(old.as_deref().unwrap_or_default())
        .map_err(|_| Failure::new("config_parse_error", "Configuration is not UTF-8", 1))?;
    let launch = json!({"command":command,"args":[mode]});
    let (new, action, entry) = if client == "codex" {
        let mut doc = text
            .parse::<DocumentMut>()
            .map_err(|error| Failure::new("config_parse_error", error, 1))?;
        if doc.get("mcp_servers").is_some_and(|item| !item.is_table())
            || doc
                .get("mcp_servers")
                .and_then(|item| item.get(name))
                .is_some_and(|item| !item.is_table())
        {
            return Err(Failure::new(
                "config_shape_unsupported",
                "Codex mcp_servers must use tables",
                1,
            ));
        }
        let existed = doc
            .get("mcp_servers")
            .and_then(|item| item.get(name))
            .is_some();
        if doc.get("mcp_servers").is_none() {
            doc["mcp_servers"] = Item::Table(Table::new());
        }
        if !existed {
            doc["mcp_servers"][name] = Item::Table(Table::new());
        }
        let table = doc["mcp_servers"][name].as_table_mut().ok_or_else(|| {
            Failure::new("config_shape_unsupported", "MCP server is not a table", 1)
        })?;
        for (key, wanted) in [
            ("command", value(command.to_string_lossy().as_ref())),
            ("args", value(toml_edit::Array::from_iter([mode]))),
        ] {
            if table
                .get(key)
                .is_none_or(|old| old.to_string().trim() != wanted.to_string().trim())
            {
                let decor = table
                    .get(key)
                    .and_then(Item::as_value)
                    .map(|v| v.decor().clone());
                let mut wanted = wanted;
                if let (Some(decor), Some(value)) = (decor, wanted.as_value_mut()) {
                    *value.decor_mut() = decor;
                }
                table.insert(key, wanted);
            }
        }
        if !table.contains_key("tool_timeout_sec") {
            table.insert("tool_timeout_sec", value(180));
        }
        let new = doc.to_string();
        let action = if new == text {
            "unchanged"
        } else if existed {
            "update"
        } else {
            "create"
        };
        (new, action, launch.clone())
    } else {
        let key = if client == "opencode" {
            "mcp"
        } else if client == "vscode" {
            "servers"
        } else {
            "mcpServers"
        };
        let mut original = if text.trim().is_empty() { "{}" } else { text };
        let doc = match parse_jsonc(original) {
            Ok(value) => value,
            Err(_) if args.flag("force") => {
                original = "{}";
                json!({})
            }
            Err(error) => return Err(error),
        };
        if !doc.is_object() || doc.get(key).is_some_and(|value| !value.is_object()) {
            return Err(Failure::new(
                "config_shape_unsupported",
                "Client server container must be an object",
                1,
            ));
        }
        let previous = &doc[key][name];
        let mut entry = if previous.is_object() {
            previous.clone()
        } else {
            json!({})
        };
        if client == "opencode" {
            entry["type"] = json!("local");
            entry["command"] = json!([command, mode]);
            entry["enabled"] = json!(true);
        } else {
            entry["command"] = json!(command);
            entry["args"] = json!([mode]);
            if ["claude", "vscode"].contains(&client.as_str()) {
                entry["type"] = json!("stdio");
            }
        }
        let action = if previous == &entry {
            "unchanged"
        } else if previous.is_null() {
            "create"
        } else {
            "update"
        };
        let new = if action == "unchanged" {
            text.into()
        } else {
            set_json(original, &[key, name], &entry)?
        };
        (new, action, entry)
    };
    let backup = write_config(&path, old.as_deref(), new.as_bytes(), args.flag("dry-run"))?;
    Ok(
        json!({"client":client,"name":name,"path":path,"action":action,"written":action!="unchanged"&&!args.flag("dry-run"),"backup":backup,"launch":launch,"entry":entry,"notes":[]}),
    )
}

fn files(
    path: &Path,
    prefix: &Path,
    out: &mut std::collections::BTreeMap<PathBuf, Vec<u8>>,
) -> Result<()> {
    for entry in fs::read_dir(path)? {
        let entry = entry?;
        let kind = entry.file_type()?;
        if kind.is_symlink() {
            return Err(Failure::new(
                "skill_invalid",
                "Skill source cannot contain symlinks",
                1,
            ));
        }
        if kind.is_dir() {
            files(&entry.path(), prefix, out)?;
        } else if kind.is_file() {
            out.insert(
                entry
                    .path()
                    .strip_prefix(prefix)
                    .map_err(|_| Failure::new("skill_invalid", "Invalid skill path", 1))?
                    .to_path_buf(),
                fs::read(entry.path())?,
            );
        }
    }
    Ok(())
}
pub fn skill(args: &Arguments) -> Result<Value> {
    let source = runtime::resources()?.join("skills/macos-computer-use");
    let mut wanted = Default::default();
    files(&source, &source, &mut wanted)?;
    let front = fs::read_to_string(source.join("SKILL.md"))?;
    if !front.starts_with("---\n")
        || !front.lines().any(|line| line == "name: macos-computer-use")
        || !front
            .lines()
            .any(|line| line.starts_with("description: ") && line.len() <= 513)
    {
        return Err(Failure::new(
            "skill_invalid",
            "Skill frontmatter must name macos-computer-use and include a description of at most 500 characters",
            1,
        ));
    }
    let choice = args.positional.first().map(String::as_str).unwrap_or("all");
    let targets = match choice {
        "all" => vec!["claude", "codex"],
        "claude" | "codex" => vec![choice],
        _ => return Err(Failure::usage("install-skill takes claude, codex or all")),
    };
    let mut results = Vec::new();
    for target in targets {
        let directory = if target == "claude" {
            override_dir("CLAUDE_CONFIG_DIR", home().join(".claude"))
        } else {
            override_dir("CODEX_HOME", home().join(".codex"))
        }
        .join("skills");
        let directory = directory.canonicalize().unwrap_or(directory);
        let path = directory.join("macos-computer-use");
        let metadata = fs::symlink_metadata(&path).ok();
        if metadata
            .as_ref()
            .is_some_and(|m| m.file_type().is_symlink())
            && !args.flag("force")
        {
            return Err(Failure::new(
                "skill_is_symlink",
                "Skill is a symlink; pass --force to keep it as a backup and replace",
                1,
            ));
        }
        let mut existing = Default::default();
        let same = !metadata
            .as_ref()
            .is_some_and(|metadata| metadata.file_type().is_symlink())
            && files(&path, &path, &mut existing).is_ok()
            && existing == wanted;
        let action = if same {
            "unchanged"
        } else if metadata.is_some() {
            "update"
        } else {
            "create"
        };
        let mut backup = None;
        if !same && !args.flag("dry-run") {
            fs::create_dir_all(&directory)?;
            let stage = directory.join(format!(".mcu-skill-{}", uuid::Uuid::new_v4()));
            fs::create_dir(&stage)?;
            for (relative, bytes) in &wanted {
                let output = stage.join(relative);
                if let Some(parent) = output.parent() {
                    fs::create_dir_all(parent)?;
                }
                runtime::atomic_file(&output, bytes, false)?;
            }
            if metadata.is_some() {
                let saved = directory.join(format!(
                    "macos-computer-use.mcu-backup-{}",
                    uuid::Uuid::new_v4()
                ));
                fs::rename(&path, &saved)?;
                backup = Some(saved);
            }
            if let Err(error) = fs::rename(&stage, &path) {
                if let Some(saved) = &backup {
                    let _ = fs::rename(saved, &path);
                }
                let _ = fs::remove_dir_all(&stage);
                return Err(error.into());
            }
        }
        results.push(json!({"target":target,"directory":directory,"path":path,"action":action,"written":!same&&!args.flag("dry-run"),"backup":backup}));
    }
    Ok(json!({"results":results}))
}
