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

// Parse JSONC without touching its original bytes. All managed edits target one value span or
// insert one property. Unrelated entries, comments, key order and whitespace survive verbatim.
fn skip(bytes: &[u8], index: &mut usize) -> Result<()> {
    loop {
        while bytes.get(*index).is_some_and(u8::is_ascii_whitespace) {
            *index += 1;
        }
        if bytes.get(*index..*index + 2) == Some(b"//") {
            while bytes.get(*index).is_some_and(|b| *b != b'\n') {
                *index += 1;
            }
        } else if bytes.get(*index..*index + 2) == Some(b"/*") {
            *index += 2;
            while bytes.get(*index..*index + 2) != Some(b"*/") {
                if *index >= bytes.len() {
                    return Err(Failure::new(
                        "config_parse_error",
                        "Unterminated JSON comment",
                        1,
                    ));
                }
                *index += 1;
            }
            *index += 2;
        } else {
            return Ok(());
        }
    }
}
fn string_end(bytes: &[u8], start: usize) -> Result<usize> {
    let mut i = start + 1;
    while let Some(byte) = bytes.get(i) {
        if *byte == b'\\' {
            i += 2;
        } else if *byte == b'"' {
            return Ok(i + 1);
        } else {
            i += 1;
        }
    }
    Err(Failure::new(
        "config_parse_error",
        "Unterminated JSON string",
        1,
    ))
}
fn value_end(bytes: &[u8], start: usize) -> Result<usize> {
    match bytes.get(start) {
        Some(b'"') => string_end(bytes, start),
        Some(b'{') | Some(b'[') => {
            let end = if bytes[start] == b'{' { b'}' } else { b']' };
            let mut i = start + 1;
            loop {
                skip(bytes, &mut i)?;
                if bytes.get(i) == Some(&end) {
                    return Ok(i + 1);
                }
                if bytes.get(i) == Some(&b'"') {
                    i = string_end(bytes, i)?;
                } else if matches!(bytes.get(i), Some(b'{') | Some(b'[')) {
                    i = value_end(bytes, i)?;
                } else if i >= bytes.len() {
                    return Err(Failure::new(
                        "config_parse_error",
                        "Unterminated JSON container",
                        1,
                    ));
                } else {
                    i += 1;
                }
            }
        }
        Some(_) => {
            let mut i = start;
            while bytes
                .get(i)
                .is_some_and(|b| !matches!(b, b',' | b'}' | b']' | b'\n' | b'\r'))
            {
                i += 1;
            }
            Ok(i)
        }
        None => Err(Failure::new("config_parse_error", "Missing JSON value", 1)),
    }
}
fn properties(text: &str, start: usize) -> Result<Vec<(String, usize, usize)>> {
    let bytes = text.as_bytes();
    if bytes.get(start) != Some(&b'{') {
        return Err(Failure::new(
            "config_shape_unsupported",
            "Managed configuration container must be an object",
            1,
        ));
    }
    let mut i = start + 1;
    let mut out = Vec::new();
    loop {
        skip(bytes, &mut i)?;
        if bytes.get(i) == Some(&b'}') {
            return Ok(out);
        }
        if bytes.get(i) != Some(&b'"') {
            return Err(Failure::new(
                "config_parse_error",
                "Object property requires a quoted key",
                1,
            ));
        }
        let end = string_end(bytes, i)?;
        let key: String = serde_json::from_str(&text[i..end])?;
        if out.iter().any(|(existing, _, _)| existing == &key) {
            return Err(Failure::new(
                "config_parse_error",
                "Duplicate JSON property",
                1,
            ));
        }
        i = end;
        skip(bytes, &mut i)?;
        if bytes.get(i) != Some(&b':') {
            return Err(Failure::new(
                "config_parse_error",
                "Missing property colon",
                1,
            ));
        }
        i += 1;
        skip(bytes, &mut i)?;
        let start = i;
        i = value_end(bytes, i)?;
        out.push((key, start, i));
        skip(bytes, &mut i)?;
        match bytes.get(i) {
            Some(b',') => i += 1,
            Some(b'}') => return Ok(out),
            _ => {
                return Err(Failure::new(
                    "config_parse_error",
                    "Missing object delimiter",
                    1,
                ));
            }
        }
    }
}
pub fn parse_jsonc(text: &str) -> Result<Value> {
    let bytes = text.as_bytes();
    let mut cleaned = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'"' {
            let end = string_end(bytes, i)?;
            cleaned.extend_from_slice(&bytes[i..end]);
            i = end;
        } else if bytes.get(i..i + 2) == Some(b"//") || bytes.get(i..i + 2) == Some(b"/*") {
            skip(bytes, &mut i)?;
            cleaned.push(b' ');
        } else {
            cleaned.push(bytes[i]);
            i += 1;
        }
    }
    // JSONC allows trailing commas. Remove them outside strings only.
    let mut i = 0;
    while i < cleaned.len() {
        if cleaned[i] == b'"' {
            i = string_end(&cleaned, i)?;
        } else if cleaned[i] == b',' {
            let mut next = i + 1;
            while cleaned.get(next).is_some_and(u8::is_ascii_whitespace) {
                next += 1;
            }
            if matches!(cleaned.get(next), Some(b'}') | Some(b']')) {
                cleaned[i] = b' ';
            }
            i += 1;
        } else {
            i += 1;
        }
    }
    serde_json::from_slice(&cleaned).map_err(|error| Failure::new("config_parse_error", error, 1))
}
fn set_json(text: &str, path: &[&str], new: &Value) -> Result<String> {
    let mut start = 0;
    skip(text.as_bytes(), &mut start)?;
    let properties = properties(text, start)?;
    if let Some((_, begin, end)) = properties.iter().find(|(key, _, _)| key == path[0]) {
        let replacement = if path.len() == 1 {
            serde_json::to_string_pretty(new)?
        } else {
            set_json(&text[*begin..*end], &path[1..], new)?
        };
        return Ok(format!(
            "{}{}{}",
            &text[..*begin],
            replacement,
            &text[*end..]
        ));
    }
    let mut nested = new.clone();
    for key in path[1..].iter().rev() {
        nested = json!({*key:nested});
    }
    let end = value_end(text.as_bytes(), start)? - 1;
    // Insert after the final property, preserving comments following it. Respect an existing
    // trailing comma rather than producing two commas.
    let insertion = if let Some((_, _, last)) = properties.last() {
        *last
    } else {
        start + 1
    };
    let mut after = insertion;
    skip(text.as_bytes(), &mut after)?;
    let trailing = text.as_bytes().get(after) == Some(&b',');
    let separator = if properties.is_empty() || trailing {
        ""
    } else {
        ","
    };
    let position = if trailing { after + 1 } else { insertion };
    let suffix = if trailing { "," } else { "" };
    let property = format!(
        "{separator}\n  {}: {}{suffix}\n",
        serde_json::to_string(path[0])?,
        serde_json::to_string_pretty(&nested)?
    );
    let _ = end;
    Ok(format!(
        "{}{}{}",
        &text[..position],
        property,
        &text[position..]
    ))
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
    let command = env::current_exe()?.canonicalize()?;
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
        let original = if text.trim().is_empty() { "{}" } else { text };
        let doc = parse_jsonc(original)?;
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
        let same = files(&path, &path, &mut existing).is_ok() && existing == wanted;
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
