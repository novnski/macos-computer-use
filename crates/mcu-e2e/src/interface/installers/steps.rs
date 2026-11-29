//! The frozen suite's steps in their original order. Each comment names the frozen check label
//! the step ends with.
use super::{Session, is_link, path_of, read, seed};
use crate::interface::cli::capture;
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::{
    ffi::OsStr,
    fs,
    os::unix::fs::symlink,
    path::{Path, PathBuf},
    process::Command,
};

const CLIENTS: [(&str, &str); 7] = [
    ("claude", ".claude.json"),
    (
        "claude-desktop",
        "Library/Application Support/Claude/claude_desktop_config.json",
    ),
    ("codex", ".codex/config.toml"),
    ("cursor", ".cursor/mcp.json"),
    ("gemini", ".gemini/settings.json"),
    ("opencode", ".config/opencode/opencode.jsonc"),
    ("vscode", "Library/Application Support/Code/User/mcp.json"),
];
const CODEX_ORIGINAL: &str =
    "# retained comment\nmodel = \"kept\"\n[mcp_servers.other]\ncommand = \"other\"\n";
const JSON_ORIGINAL: &str = "{\n  // retained comment\n  \"keep\": [3, 2, 1],\n  \"KEY\": {\"other\": {\"command\": \"other\", \"env\": {\"TOKEN\": \"placeholder\"}}},\n}\n";

fn backups(directory: &Path) -> Result<Vec<String>> {
    let mut names = Vec::new();
    for entry in fs::read_dir(directory)? {
        let name = entry?.file_name().to_string_lossy().into_owned();
        if name.contains("mcu-backup") {
            names.push(name);
        }
    }
    names.sort();
    Ok(names)
}

/// The frozen suite compared path strings, so a reply must spell the path exactly.
fn same_spelling(reply: &Value, path: &Path) -> bool {
    reply.as_str().map(OsStr::new) == Some(path.as_os_str())
}

fn rows(reply: &Value) -> Result<&Vec<Value>> {
    reply["results"]
        .as_array()
        .context("the reply has no results")
}

/// `<client>: create/dry-run/unchanged/update/comment/exact-backup`, once per client.
pub(super) fn clients(session: &mut Session) -> Result<()> {
    ensure!(
        session.mcu(&["version"], 0)?["runtime"] == "rust",
        "version does not report the Rust runtime"
    );
    for (client, relative) in CLIENTS {
        let key = match client {
            "vscode" => "servers",
            "opencode" => "mcp",
            _ => "mcpServers",
        };
        let original = if client == "codex" {
            CODEX_ORIGINAL.to_owned()
        } else {
            JSON_ORIGINAL.replace("KEY", key)
        };
        let path = session.home.join(relative);
        seed(&path, &original)?;
        let dry = session.mcu(&["install-client", client, "--dry-run"], 0)?;
        ensure!(dry["written"] == false, "{client}: dry run reports a write");
        ensure!(
            read(&path)? == original,
            "{client}: dry run changed the file"
        );
        let created = session.mcu(&["install-client", client], 0)?;
        ensure!(
            created["action"] == "create",
            "{client}: action is not create"
        );
        ensure!(
            read(path_of(&created["backup"], "create backup")?)? == original,
            "{client}: the backup is not the original"
        );
        let written = read(&path)?;
        ensure!(
            written.contains("retained comment"),
            "{client}: the comment was lost"
        );
        ensure!(
            written.contains("\"other\"") || written.contains("mcp_servers.other"),
            "{client}: the other server was lost"
        );
        let again = session.mcu(&["install-client", client], 0)?;
        ensure!(
            again["action"] == "unchanged",
            "{client}: repeat is not unchanged"
        );
        ensure!(read(&path)? == written, "{client}: repeat rewrote the file");
        let updated = session.mcu(&["install-client", client, "--gateway"], 0)?;
        ensure!(
            updated["action"] == "update",
            "{client}: action is not update"
        );
        ensure!(
            read(path_of(&updated["backup"], "update backup")?)? == written,
            "{client}: the update backup is not the previous file"
        );
        let gateway_written = read(&path)?;
        ensure!(
            gateway_written.contains("gateway"),
            "{client}: the gateway entry is missing"
        );
        ensure!(
            gateway_written.contains("retained comment"),
            "{client}: the update lost the comment"
        );
        session.passed(&format!(
            "{client}: create/dry-run/unchanged/update/comment/exact-backup"
        ));
    }
    Ok(())
}

/// Corrupt and wrongly shaped configs are refused byte for byte; a linked config stays a link.
pub(super) fn refusals(session: &mut Session) -> Result<()> {
    let cursor = session.home.join(".cursor/mcp.json");
    fs::write(&cursor, "{broken")?;
    session.mcu(&["install-client", "cursor"], 1)?;
    ensure!(read(&cursor)? == "{broken", "a corrupt config was changed");
    let forced = session.mcu(&["install-client", "cursor", "--force"], 0)?;
    ensure!(
        read(path_of(&forced["backup"], "forced backup")?)? == "{broken",
        "the forced backup is not the corrupt file"
    );
    let linked = session.home.join("shared.json");
    seed(&linked, "{\"keep\":true}\n")?;
    let link_home = session.home.join("linked");
    fs::create_dir(&link_home)?;
    symlink(&linked, link_home.join(".claude.json"))?;
    let previous = std::mem::replace(&mut session.claude_home, link_home.clone());
    session.mcu(&["install-client", "claude"], 0)?;
    session.claude_home = previous;
    ensure!(
        read(&linked)?.contains("macos-computer-use"),
        "the link target did not receive the entry"
    );
    session.passed("corrupt refusal/forced exact backup/symlinked config target");
    ensure!(
        is_link(&link_home.join(".claude.json"))?,
        "the linked config was replaced by a file"
    );

    let cursor_original = read(&cursor)?;
    let directory = cursor.parent().context("cursor config has no parent")?;
    for malformed in [
        "[]",
        "{\"mcpServers\":null}",
        "{\"mcpServers\":[]}",
        "{\"mcpServers\":\"invalid\"}",
    ] {
        fs::write(&cursor, malformed)?;
        let before = backups(directory)?;
        session.mcu(&["install-client", "cursor"], 1)?;
        ensure!(read(&cursor)? == malformed, "{malformed} was changed");
        ensure!(
            backups(directory)? == before,
            "{malformed} left a new backup"
        );
    }
    fs::write(&cursor, cursor_original)?;
    let codex = session.home.join(".codex/config.toml");
    let codex_original = read(&codex)?;
    let malformed_toml = "[mcp_servers]\nmacos-computer-use = \"invalid\"\n";
    fs::write(&codex, malformed_toml)?;
    session.mcu(&["install-client", "codex"], 1)?;
    ensure!(
        read(&codex)? == malformed_toml,
        "malformed TOML was changed"
    );
    fs::write(&codex, codex_original)?;
    session.passed("malformed JSON/TOML container shapes refused byte-identically without backups");
    Ok(())
}

/// `client runtime updates preserve user env, custom fields, other servers and timeout`.
pub(super) fn preserved_fields(session: &mut Session) -> Result<()> {
    let cursor = session.home.join(".cursor/mcp.json");
    let env_config = "{\"keep\":true,\"mcpServers\":{\"macos-computer-use\":{\"command\":\"old-placeholder\",\"args\":[\"old\"],\"env\":{\"LOCAL_CANARY\":\"keep-value\"},\"custom\":true},\"other\":{\"command\":\"keep-other\"}}}\n";
    fs::write(&cursor, env_config)?;
    let env_update = session.mcu(&["install-client", "cursor", "--gateway"], 0)?;
    let readback: Value = serde_json::from_str(&read(&cursor)?)?;
    let entry = &readback["mcpServers"]["macos-computer-use"];
    ensure!(
        entry["env"] == json!({"LOCAL_CANARY": "keep-value"}),
        "the user's env was not kept exactly"
    );
    ensure!(entry["custom"] == true, "the custom field was lost");
    ensure!(
        readback["mcpServers"]["other"]["command"] == "keep-other",
        "the other server was changed"
    );
    ensure!(
        entry["args"] == json!(["gateway"]),
        "args are not the gateway"
    );
    ensure!(
        read(path_of(&env_update["backup"], "env update backup")?)? == env_config,
        "the env update backup is not the previous file"
    );
    let codex = session.home.join(".codex/config.toml");
    let toml_env = "[mcp_servers.macos-computer-use]\ncommand = \"old-placeholder\"\nargs = [\"old\"]\ntool_timeout_sec = 90\n[mcp_servers.macos-computer-use.env]\nLOCAL_CANARY = \"keep-value\"\n";
    fs::write(&codex, toml_env)?;
    session.mcu(&["install-client", "codex", "--gateway"], 0)?;
    let env_toml = read(&codex)?;
    ensure!(
        env_toml.contains("LOCAL_CANARY = \"keep-value\""),
        "the TOML env was lost"
    );
    ensure!(
        env_toml.contains("tool_timeout_sec = 90"),
        "the TOML timeout was lost"
    );
    session.passed(
        "client runtime updates preserve user env, custom fields, other servers and timeout",
    );
    Ok(())
}

/// `CODEX_HOME/CLAUDE_CONFIG_DIR overrides keep default configs untouched`.
pub(super) fn overrides(session: &mut Session) -> Result<()> {
    let codex = session.home.join(".codex/config.toml");
    let claude = session.home.join(".claude.json");
    let default_codex = read(&codex)?;
    let default_claude = read(&claude)?;
    let alternate_codex = session.home.join("alternate-codex");
    let alternate_claude = session.home.join("alternate-claude");
    let original_codex = std::mem::replace(&mut session.codex_home, alternate_codex.clone());
    let original_claude = std::mem::replace(&mut session.claude_home, alternate_claude.clone());
    let verdict = (|| -> Result<()> {
        let codex_path = session.mcu(&["install-client", "codex"], 0)?["path"].clone();
        ensure!(
            same_spelling(&codex_path, &alternate_codex.join("config.toml")),
            "codex did not follow CODEX_HOME"
        );
        let claude_path = session.mcu(&["install-client", "claude"], 0)?["path"].clone();
        ensure!(
            same_spelling(&claude_path, &alternate_claude.join(".claude.json")),
            "claude did not follow CLAUDE_CONFIG_DIR"
        );
        let skills = session.mcu(&["install-skill", "all"], 0)?;
        for row in rows(&skills)? {
            let prefix = if row["target"] == "codex" {
                &alternate_codex
            } else {
                &alternate_claude
            };
            let prefix = prefix.to_string_lossy();
            ensure!(
                row["path"]
                    .as_str()
                    .is_some_and(|path| path.starts_with(&*prefix)),
                "a skill left its override directory"
            );
        }
        ensure!(read(&codex)? == default_codex, "the default codex changed");
        ensure!(
            read(&claude)? == default_claude,
            "the default claude changed"
        );
        Ok(())
    })();
    session.codex_home = original_codex;
    session.claude_home = original_claude;
    verdict?;
    session.passed("CODEX_HOME/CLAUDE_CONFIG_DIR overrides keep default configs untouched");
    Ok(())
}

/// `npx cache client registration refused without changing configuration`.
pub(super) fn package_cache(session: &mut Session, dir: &Path, candidate: &Path) -> Result<()> {
    let cached = dir.join("_npx/native-cache/app/macOS Computer Use Worker.app");
    fs::create_dir_all(cached.parent().context("cache path has no parent")?)?;
    let copied = capture(Command::new("/usr/bin/ditto").arg(candidate).arg(&cached))?;
    ensure!(copied.code == Some(0), "ditto: {}", copied.stderr.trim());
    let claude = session.home.join(".claude.json");
    let before = read(&claude)?;
    session.run(
        &cached.join("Contents/MacOS/mcu"),
        &["install-client", "claude"],
        1,
    )?;
    ensure!(
        read(&claude)? == before,
        "a cached launcher changed the config"
    );
    session.passed("npx cache client registration refused without changing configuration");
    Ok(())
}

/// `skill create/unchanged/frontmatter`, then the edited-skill and linked-skill contracts.
pub(super) fn skills(session: &mut Session) -> Result<()> {
    let skill = session.mcu(&["install-skill", "all"], 0)?;
    let installed = rows(&skill)?;
    ensure!(installed.len() == 2, "expected two skill targets");
    for row in installed {
        ensure!(
            read(path_of(&row["path"], "skill")?.join("SKILL.md"))?
                .contains("name: macos-computer-use"),
            "skill frontmatter is missing"
        );
    }
    let repeat = session.mcu(&["install-skill", "all"], 0)?;
    ensure!(
        rows(&repeat)?
            .iter()
            .all(|row| row["action"] == "unchanged"),
        "a repeated skill install is not unchanged"
    );
    session.passed("skill create/unchanged/frontmatter");

    let target = |name: &str| -> Result<PathBuf> {
        let row = installed
            .iter()
            .find(|row| row["target"] == name)
            .with_context(|| format!("no {name} skill row"))?;
        path_of(&row["path"], "skill")
    };
    let claude_skill = target("claude")?;
    let codex_skill = target("codex")?;
    fs::write(claude_skill.join("SKILL.md"), "user-edited skill\n")?;
    let edited = session.mcu(&["install-skill", "claude"], 0)?;
    let edited_backup = path_of(&edited["results"][0]["backup"], "edited skill backup")?;
    ensure!(
        read(edited_backup.join("SKILL.md"))? == "user-edited skill\n",
        "the edited skill was not kept in the backup"
    );
    let shared = session.home.join("shared-skill");
    fs::rename(&codex_skill, &shared)?;
    let shared_text = read(shared.join("SKILL.md"))?;
    symlink(&shared, &codex_skill)?;
    session.mcu(&["install-skill", "codex"], 1)?;
    ensure!(
        is_link(&codex_skill)?,
        "a refused install replaced the link"
    );
    ensure!(
        read(shared.join("SKILL.md"))? == shared_text,
        "a refused install wrote through the link"
    );
    let dry = session.mcu(&["install-skill", "codex", "--force", "--dry-run"], 0)?;
    ensure!(
        dry["results"][0]["action"] == "update",
        "the forced dry run is not an update"
    );
    ensure!(is_link(&codex_skill)?, "a dry run replaced the link");
    let forced = session.mcu(&["install-skill", "codex", "--force"], 0)?;
    let backup = path_of(&forced["results"][0]["backup"], "forced skill backup")?;
    ensure!(is_link(&backup)?, "the forced backup is not the link");
    ensure!(
        fs::read_link(&backup)?.as_os_str() == shared.as_os_str(),
        "the backed-up link names another target"
    );
    ensure!(!is_link(&codex_skill)?, "the forced install left a link");
    ensure!(
        read(shared.join("SKILL.md"))? == shared_text,
        "the forced install changed the external target"
    );
    session.passed("edited skill backup and symlink refusal/forced copy preserve external target");
    Ok(())
}
