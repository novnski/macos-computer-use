//! Activity preferences retain the existing worker's settings.json contract.
use serde_json::{Value, json};
use std::{
    fs::{self, OpenOptions},
    io::{Read, Write},
    os::unix::fs::{DirBuilderExt, OpenOptionsExt, PermissionsExt},
    path::PathBuf,
};
pub fn directory() -> PathBuf {
    let test = std::env::var("MACOS_COMPUTER_USE_E2E_VM").as_deref() == Ok("1");
    let private = std::env::var_os("MACOS_COMPUTER_USE_ENGINE_SOCKET")
        .map(PathBuf::from)
        .is_some_and(|p| p != mcu_engine::default_engine_socket());
    if (test || private)
        && let Some(path) = std::env::var_os("MACOS_COMPUTER_USE_ACTIVITY_DIR")
    {
        return path.into();
    }
    PathBuf::from(std::env::var_os("HOME").unwrap_or_default()).join(if test {
        "Library/Caches/macos-computer-use/rust-activity-e2e"
    } else {
        "Library/Application Support/macos-computer-use/activity"
    })
}
pub fn secure_directory() -> Result<PathBuf, String> {
    let root = directory();
    fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(&root)
        .map_err(|e| e.to_string())?;
    let meta = root.symlink_metadata().map_err(|e| e.to_string())?;
    if !meta.is_dir() || meta.file_type().is_symlink() {
        return Err("Activity directory cannot be a symlink".into());
    }
    fs::set_permissions(&root, fs::Permissions::from_mode(0o700)).map_err(|e| e.to_string())?;
    Ok(root)
}
pub fn read() -> Result<Value, String> {
    let mut value = json!({"thumbnails":false,"displayAwakeAllowed":false,"notices":false,"noticePosition":"top-center","maxEntries":5000,"maxAgeDays":30,"enabled":true});
    let root = directory();
    if root
        .symlink_metadata()
        .is_ok_and(|m| !m.is_dir() || m.file_type().is_symlink())
    {
        return Err("Activity directory cannot be a symlink".into());
    }
    let mut file = match OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(root.join("settings.json"))
    {
        Ok(f) => f,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(value),
        Err(e) => return Err(e.to_string()),
    };
    if !file.metadata().map_err(|e| e.to_string())?.is_file() {
        return Err("Activity settings must be a regular file".into());
    }
    let mut data = Vec::new();
    (&mut file)
        .take(65537)
        .read_to_end(&mut data)
        .map_err(|e| e.to_string())?;
    if data.len() > 65536 {
        return Err("Activity settings exceed their bound".into());
    }
    let raw: Value = serde_json::from_slice(&data)
        .map_err(|_| "Activity settings are corrupt; existing data was preserved".to_owned())?;
    let raw = raw
        .as_object()
        .ok_or("Activity settings must be an object")?;
    for (key, item) in raw {
        if let Some(default) = value.get(key)
            && (default.is_boolean() != item.is_boolean()
                || default.is_number() != item.is_number()
                || default.is_string() != item.is_string())
        {
            continue;
        }
        value[key] = item.clone();
    }
    value["maxAgeDays"] = json!(value["maxAgeDays"].as_u64().unwrap_or(30).clamp(1, 365));
    value["maxEntries"] = json!(value["maxEntries"].as_u64().unwrap_or(5000).clamp(1, 5000));
    if !["top-center", "top-right", "bottom-center", "bottom-right"]
        .contains(&value["noticePosition"].as_str().unwrap_or(""))
    {
        value["noticePosition"] = json!("top-center");
    }
    Ok(value)
}
pub fn update(key: &str, item: Value) -> Result<Value, String> {
    match key {
        "thumbnails" | "displayAwakeAllowed" | "notices" | "enabled" if item.is_boolean() => {}
        "noticePosition"
            if ["top-center", "top-right", "bottom-center", "bottom-right"]
                .contains(&item.as_str().unwrap_or("")) => {}
        "maxAgeDays" if item.as_u64().is_some_and(|n| (1..=365).contains(&n)) => {}
        "maxEntries" if item.as_u64().is_some_and(|n| (1..=5000).contains(&n)) => {}
        _ => return Err("Invalid activity setting".into()),
    }
    let mut value = read()?;
    value[key] = item.clone();
    let root = secure_directory()?;
    let path = root.join(format!(".settings-{}.partial", std::process::id()));
    let result = (|| {
        let mut f = OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW)
            .open(&path)
            .map_err(|e| e.to_string())?;
        f.write_all(&serde_json::to_vec(&value).map_err(|e| e.to_string())?)
            .and_then(|()| f.sync_all())
            .map_err(|e| e.to_string())?;
        fs::rename(&path, root.join("settings.json")).map_err(|e| e.to_string())
    })();
    if result.is_err() {
        let _ = fs::remove_file(path);
    }
    result?;
    let actual = read()?;
    if actual[key] != item {
        return Err("Activity settings readback did not match".into());
    }
    Ok(actual)
}
