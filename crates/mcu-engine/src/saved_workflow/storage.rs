use super::{FORMAT, fail, flag, text};
use crate::EngineError;
use serde_json::{Value, json};
#[cfg(unix)]
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::{
    fs::{self, File, OpenOptions},
    io::{Read, Write},
    path::{Path, PathBuf},
};
const MAX_BYTES: u64 = 4 * 1024 * 1024;
pub(super) fn directory() -> PathBuf {
    std::env::var_os("MACOS_COMPUTER_USE_WORKFLOW_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            PathBuf::from(std::env::var_os("HOME").unwrap_or_default())
                .join("Library/Application Support/macos-computer-use/workflows")
        })
}
pub(super) fn check_name(name: &str) -> Result<(), EngineError> {
    if name.is_empty()
        || name.len() > 64
        || !name.as_bytes()[0].is_ascii_alphanumeric()
        || name.contains("..")
        || !name
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b"._-".contains(&b))
    {
        return Err(fail(
            "invalid_workflow_name",
            "Names must be 1-64 lowercase letters/digits, dot, underscore or hyphen, with no '..'",
        ));
    }
    Ok(())
}
fn io(error: std::io::Error) -> EngineError {
    fail("workflow_storage_failed", &error.to_string())
}
fn checked_metadata(path: &Path, directory: bool) -> Result<Option<fs::Metadata>, EngineError> {
    let meta = match fs::symlink_metadata(path) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(io(e)),
    };
    #[cfg(unix)]
    let safe = meta.uid() == unsafe { getuid() } && (!directory || meta.mode() & 0o022 == 0);
    #[cfg(not(unix))]
    let safe = false;
    if !safe
        || meta.file_type().is_symlink()
        || if directory {
            !meta.is_dir()
        } else {
            !meta.is_file()
        }
    {
        return Err(fail(
            "workflow_storage_unsafe",
            "Workflow storage must be owned by the current user, never a link, and directories cannot be writable by others",
        ));
    }
    Ok(Some(meta))
}
#[cfg(unix)]
unsafe extern "C" {
    fn getuid() -> u32;
}
fn safe_directory() -> Result<PathBuf, EngineError> {
    let path = directory();
    if checked_metadata(&path, true)?.is_none() {
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            let mut builder = fs::DirBuilder::new();
            builder.recursive(true).mode(0o700);
            builder.create(&path).map_err(io)?;
        }
        #[cfg(not(unix))]
        fs::create_dir_all(&path).map_err(io)?;
    }
    checked_metadata(&path, true)?;
    Ok(path)
}
fn open(path: &Path, create: bool) -> Result<File, EngineError> {
    let mut options = OpenOptions::new();
    options.read(true).write(create).create(create);
    #[cfg(target_os = "macos")]
    options.mode(0o600).custom_flags(0x100); // O_NOFOLLOW
    #[cfg(all(unix, not(target_os = "macos")))]
    options.mode(0o600).custom_flags(0x20000); // O_NOFOLLOW
    options.open(path).map_err(io)
}
fn locked() -> Result<(PathBuf, File), EngineError> {
    let directory = safe_directory()?;
    let lockpath = directory.join(".store.lock");
    checked_metadata(&lockpath, false)?;
    let lock = open(&lockpath, true)?;
    lock.lock().map_err(io)?;
    checked_metadata(&lockpath, false)?;
    Ok((directory, lock))
}
fn file(directory: &Path, name: &str) -> Result<PathBuf, EngineError> {
    check_name(name)?;
    Ok(directory.join(format!("{name}.workflow.js")))
}
pub(super) fn validate(workflow: &Value) -> Result<(), EngineError> {
    if text(workflow, "format") != FORMAT {
        return Err(fail("workflow_invalid", "Unsupported workflow format"));
    }
    check_name(text(workflow, "name"))?;
    let params = workflow["params"]
        .as_object()
        .ok_or_else(|| fail("workflow_invalid", "params must be an object"))?;
    for (name, param) in params {
        if name.is_empty()
            || name.len() > 64
            || !name
                .bytes()
                .enumerate()
                .all(|(i, b)| b.is_ascii_alphabetic() || b == b'_' || (i > 0 && b.is_ascii_digit()))
            || !param.is_object()
            || param.get("default").is_some_and(|v| !v.is_string())
            || (flag(param, "secret", false) && param.get("default").is_some())
        {
            return Err(fail(
                "workflow_invalid",
                "Invalid parameter or secret default",
            ));
        }
    }
    let steps = workflow["steps"]
        .as_array()
        .filter(|s| s.len() <= 500)
        .ok_or_else(|| fail("workflow_invalid", "steps must contain at most 500 steps"))?;
    let mut ids = std::collections::HashSet::new();
    for step in steps {
        if !step["id"].is_u64()
            || !ids.insert(step["id"].as_u64())
            || text(step, "app").is_empty()
            || ![
                "click",
                "set_value",
                "type_text",
                "paste",
                "press_key",
                "secondary_action",
                "select_text",
                "scroll",
                "scroll_to",
                "menu",
                "drag",
                "wait",
                "launch",
                "activate",
                "window",
            ]
            .contains(&text(step, "do"))
        {
            return Err(fail("workflow_invalid", "Invalid step id, app, or action"));
        }
        for target in [step.get("target"), step.get("to")].into_iter().flatten() {
            if target.get("elementId").is_some() || target.get("observationId").is_some() {
                return Err(fail(
                    "workflow_invalid",
                    "Saved targets cannot carry session-local ids",
                ));
            }
            if !target.is_object()
                || text(target, "role").is_empty()
                    && text(target, "text").is_empty()
                    && !(flag(target, "fragile", false) && target["point"].is_object())
            {
                return Err(fail(
                    "workflow_invalid",
                    "Target needs a role, visible text, or an explicitly fragile point",
                ));
            }
        }
        if [
            "click",
            "set_value",
            "secondary_action",
            "select_text",
            "scroll",
            "scroll_to",
            "drag",
        ]
        .contains(&text(step, "do"))
            && !step["target"].is_object()
        {
            return Err(fail(
                "workflow_invalid",
                "This action requires a semantic target",
            ));
        }
        if text(step, "do") == "drag" && !step["to"].is_object() {
            return Err(fail("workflow_invalid", "Drag requires its destination"));
        }
        if ["set_value", "type_text", "paste"].contains(&text(step, "do"))
            && !flag(step, "secret", false)
            && !step["value"].is_string()
        {
            return Err(fail("workflow_invalid", "Text action requires a value"));
        }
        validate_templates(step, params)?;
    }
    Ok(())
}
fn validate_templates(
    value: &Value,
    params: &serde_json::Map<String, Value>,
) -> Result<(), EngineError> {
    match value {
        Value::String(s) => {
            let mut rest = s.as_str();
            while let Some(i) = rest.find("{{") {
                rest = &rest[i + 2..];
                let end = rest
                    .find("}}")
                    .ok_or_else(|| fail("workflow_invalid", "Unclosed parameter template"))?;
                if !params.contains_key(&rest[..end]) {
                    return Err(fail("workflow_invalid", "Undeclared template parameter"));
                }
                rest = &rest[end + 2..];
            }
        }
        Value::Array(a) => {
            for v in a {
                validate_templates(v, params)?;
            }
        }
        Value::Object(o) => {
            for v in o.values() {
                validate_templates(v, params)?;
            }
        }
        _ => {}
    }
    Ok(())
}
fn render(workflow: &Value) -> Result<String, EngineError> {
    let mut source = format!(
        "// Workflow {}\n// Data only: edit the JSON export; this file is never executed.\n",
        text(workflow, "name")
    );
    for step in workflow["steps"].as_array().into_iter().flatten() {
        let summary = text(step, "summary").replace(['\n', '\r', '\u{2028}', '\u{2029}'], " ");
        source.push_str(&format!(
            "// {}. {}\n",
            step["id"],
            if summary.is_empty() {
                text(step, "do")
            } else {
                &summary
            }
        ));
        if let Some(expect) = step.get("expect") {
            source.push_str(&format!(
                "//    expect: {}\n",
                serde_json::to_string(expect)
                    .map_err(|_| fail("workflow_invalid", "Invalid expectation"))?
            ));
        }
        let kind = text(step, "do");
        if kind == "press_key" && text(step, "key").is_empty()
            || kind == "menu"
                && step["menuPath"]
                    .as_array()
                    .is_none_or(|a| a.is_empty() || a.iter().any(|v| !v.is_string()))
            || kind == "wait"
                && step["conditions"]
                    .as_array()
                    .is_none_or(|a| a.is_empty() || a.len() > 16)
            || kind == "select_text" && !step["value"].is_string()
        {
            return Err(fail(
                "workflow_invalid",
                "Required action arguments are missing or invalid",
            ));
        }
        if step.get("options").is_some_and(|v| !v.is_object())
            || step
                .get("expect")
                .is_some_and(|v| !v.is_null() && (!v.is_object() || !v["conditions"].is_array()))
        {
            return Err(fail("workflow_invalid", "Invalid options or expectation"));
        }
        if flag(step, "secret", false) && step.get("value").is_some() {
            return Err(fail(
                "workflow_invalid",
                "Secret steps cannot retain a value",
            ));
        }
    }
    source.push_str("export default ");
    source.push_str(
        &serde_json::to_string_pretty(workflow)
            .map_err(|_| fail("workflow_invalid", "Invalid workflow JSON"))?,
    );
    source.push_str(";\n");
    Ok(source)
}
fn loaded(directory: &Path, name: &str) -> Result<Value, EngineError> {
    let path = file(directory, name)?;
    let meta = checked_metadata(&path, false)?
        .ok_or_else(|| fail("workflow_not_found", "No workflow has that name"))?;
    if meta.len() > MAX_BYTES {
        return Err(fail("workflow_invalid", "Workflow exceeds 4 MiB"));
    }
    let mut source = String::new();
    open(&path, false)?
        .take(MAX_BYTES + 1)
        .read_to_string(&mut source)
        .map_err(io)?;
    if source.len() as u64 > MAX_BYTES {
        return Err(fail("workflow_invalid", "Workflow exceeds 4 MiB"));
    }
    let marker = "\nexport default ";
    let start = source
        .find(marker)
        .ok_or_else(|| fail("workflow_invalid", "Missing JSON export"))?;
    if !source[..start]
        .lines()
        .all(|l| l.trim().is_empty() || l.trim_start().starts_with("//"))
    {
        return Err(fail(
            "workflow_invalid",
            "Only comment lines may precede the JSON export",
        ));
    }
    let body = source[start + marker.len()..].trim().trim_end_matches(';');
    let workflow: Value = serde_json::from_str(body).map_err(|_| {
        fail(
            "workflow_invalid",
            "The export must be JSON, never executable code",
        )
    })?;
    validate(&workflow)?;
    if text(&workflow, "name") != name {
        return Err(fail(
            "workflow_invalid",
            "Workflow name differs from filename",
        ));
    }
    Ok(json!({"path":path,"hash":hash(&source),"source":source,"workflow":workflow}))
}
fn hash(source: &str) -> String {
    super::digest::hash(source.as_bytes())
}
fn write(directory: &Path, workflow: &Value, overwrite: bool) -> Result<Value, EngineError> {
    validate(workflow)?;
    let path = file(directory, text(workflow, "name"))?;
    if checked_metadata(&path, false)?.is_some() && !overwrite {
        return Err(fail(
            "workflow_exists",
            "Workflow exists; pass overwrite:true to replace it",
        ));
    }
    let source = render(workflow)?;
    if source.len() as u64 > MAX_BYTES {
        return Err(fail("workflow_invalid", "Workflow exceeds 4 MiB"));
    }
    let temporary = directory.join(format!(".{}.tmp", uuid::Uuid::new_v4()));
    let result = (|| {
        let mut options = OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        options.mode(0o600);
        let mut handle = options.open(&temporary).map_err(io)?;
        handle.write_all(source.as_bytes()).map_err(io)?;
        handle.sync_all().map_err(io)?;
        if overwrite {
            checked_metadata(&path, false)?;
            fs::rename(&temporary, &path).map_err(io)?;
        } else {
            fs::hard_link(&temporary, &path).map_err(|e| {
                if e.kind() == std::io::ErrorKind::AlreadyExists {
                    fail("workflow_exists", "Another session saved this name")
                } else {
                    io(e)
                }
            })?;
        }
        File::open(directory)
            .and_then(|f| f.sync_all())
            .map_err(io)?;
        Ok(json!({"name":workflow["name"],"path":path,"source":source,"hash":hash(&source)}))
    })();
    let _ = fs::remove_file(temporary);
    result
}
pub(super) fn load(name: &str) -> Result<Value, EngineError> {
    let (directory, _lock) = locked()?;
    loaded(&directory, name)
}
pub(super) fn save(workflow: &Value, overwrite: bool) -> Result<Value, EngineError> {
    let (directory, _lock) = locked()?;
    write(&directory, workflow, overwrite)
}
pub(super) fn remove(name: &str) -> Result<Value, EngineError> {
    let (directory, _lock) = locked()?;
    let path = file(&directory, name)?;
    checked_metadata(&path, false)?
        .ok_or_else(|| fail("workflow_not_found", "No workflow has that name"))?;
    fs::remove_file(&path).map_err(io)?;
    Ok(json!({"deleted":name,"path":path}))
}
pub(super) fn list() -> Result<Value, EngineError> {
    let (directory, _lock) = locked()?;
    let mut names = fs::read_dir(&directory)
        .map_err(io)?
        .filter_map(Result::ok)
        .filter_map(|e| {
            e.file_name()
                .to_str()
                .and_then(|s| s.strip_suffix(".workflow.js"))
                .map(str::to_owned)
        })
        .filter(|s| check_name(s).is_ok())
        .collect::<Vec<_>>();
    names.sort();
    let rows=names.iter().map(|name|match loaded(&directory,name){Ok(v)=>json!({"name":name,"path":v["path"],"description":v["workflow"]["description"],"source":v["workflow"]["source"],"recordedAt":v["workflow"]["recordedAt"],"apps":v["workflow"]["apps"],"steps":v["workflow"]["steps"].as_array().map_or(0,Vec::len),"params":v["workflow"]["params"].as_object().map(|p|p.keys().cloned().collect::<Vec<_>>())}),Err(e)=>json!({"name":name,"error":e.code(),"message":e.to_string()})}).collect::<Vec<_>>();
    Ok(json!({"directory":directory,"workflows":rows}))
}
pub(super) fn save_cache(name: &str, args: &Value) -> Result<Value, EngineError> {
    let (directory, _lock) = locked()?;
    let loaded = loaded(&directory, name)?;
    if loaded["hash"] != args["hash"] {
        return Ok(
            json!({"saved":false,"reason":"the workflow file changed since the replay loaded it"}),
        );
    }
    let mut workflow = loaded["workflow"].clone();
    let updates = args["updates"]
        .as_array()
        .ok_or_else(|| fail("workflow_invalid", "Cache updates must be an array"))?;
    let mut count = 0;
    for step in workflow["steps"].as_array_mut().into_iter().flatten() {
        if let Some(update) = updates.iter().find(|u| u["id"] == step["id"]) {
            step["cache"] = update["cache"].clone();
            count += 1;
        }
    }
    if count == 0 {
        return Ok(json!({"saved":false,"reason":"nothing to update"}));
    }
    let saved = write(&directory, &workflow, true)?;
    Ok(json!({"saved":true,"updated":count,"hash":saved["hash"]}))
}
