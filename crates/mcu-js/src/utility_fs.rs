use crate::{
    JsCallContext, JsError,
    utilities::{FILE_LIMIT, Reply, bytes},
};
use rquickjs::Value;
use serde_json::{Value as Json, json};
use std::{
    fs::{self, OpenOptions},
    io::{Read, Write},
    path::{Path, PathBuf},
    time::UNIX_EPOCH,
};

fn error(error: std::io::Error) -> JsError {
    let code = match error.kind() {
        std::io::ErrorKind::NotFound => "ENOENT",
        std::io::ErrorKind::PermissionDenied => "EACCES",
        std::io::ErrorKind::AlreadyExists => "EEXIST",
        std::io::ErrorKind::NotADirectory => "ENOTDIR",
        std::io::ErrorKind::IsADirectory => "EISDIR",
        std::io::ErrorKind::DirectoryNotEmpty => "ENOTEMPTY",
        _ => "filesystem_error",
    };
    JsError::new(code, format!("filesystem operation failed ({code})"))
}
fn path(args: &[Json], index: usize, cwd: &Path) -> Result<PathBuf, JsError> {
    let value = args
        .get(index)
        .and_then(Json::as_str)
        .filter(|path| !path.contains('\0'))
        .ok_or_else(|| JsError::new("invalid_input", "path must be a string without null bytes"))?;
    let value = PathBuf::from(value);
    Ok(if value.is_absolute() {
        value
    } else {
        cwd.join(value)
    })
}
fn metadata(value: fs::Metadata) -> Json {
    use std::os::unix::fs::MetadataExt;
    let ms = |time: std::io::Result<std::time::SystemTime>| {
        time.ok()
            .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
            .map(|duration| duration.as_secs_f64() * 1000.0)
            .unwrap_or(0.0)
    };
    json!({"size":value.len(),"mode":value.mode(),"uid":value.uid(),"gid":value.gid(),"ino":value.ino(),"dev":value.dev(),"nlink":value.nlink(),
        "atimeMs":ms(value.accessed()),"mtimeMs":ms(value.modified()),"ctimeMs":value.ctime() as f64 * 1000.0 + value.ctime_nsec() as f64 / 1_000_000.0,
        "birthtimeMs":ms(value.created()),"file":value.is_file(),"directory":value.is_dir(),"symlink":value.is_symlink()})
}
pub(crate) fn read(path: &Path, control: &JsCallContext) -> Result<Vec<u8>, JsError> {
    use std::os::unix::fs::OpenOptionsExt;
    let mut file = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NONBLOCK)
        .open(path)
        .map_err(error)?;
    let info = file.metadata().map_err(error)?;
    if !info.is_file() || info.len() > FILE_LIMIT as u64 {
        return Err(JsError::new(
            "output_limit",
            "read requires a regular file of at most 16 MiB",
        ));
    }
    let mut result = Vec::with_capacity(info.len() as usize);
    let mut chunk = [0; 64 * 1024];
    loop {
        control.check()?;
        let count = file.read(&mut chunk).map_err(error)?;
        if count == 0 {
            break;
        }
        if result.len() + count > FILE_LIMIT {
            return Err(JsError::new("output_limit", "file exceeds 16 MiB"));
        }
        result.extend_from_slice(&chunk[..count]);
    }
    Ok(result)
}

pub(crate) fn dispatch(
    method: &str,
    args: &[Json],
    input: Option<Value<'_>>,
    cwd: &mut PathBuf,
    control: &JsCallContext,
) -> Result<Reply, JsError> {
    control.check()?;
    if method == "cwd" {
        return Ok(Reply::Json(json!(cwd)));
    }
    let target = path(args, 0, cwd)?;
    let option = args.get(1).unwrap_or(&Json::Null);
    let boolean = |name| option.get(name).and_then(Json::as_bool).unwrap_or(false);
    let effect = if matches!(
        method,
        "write"
            | "append"
            | "mkdir"
            | "rm"
            | "unlink"
            | "rename"
            | "copy"
            | "rmdir"
            | "symlink"
            | "chmod"
            | "truncate"
    ) {
        Some(control.begin_effect("runtime.filesystem")?)
    } else {
        None
    };
    let result = match method {
        "read" => return read(&target, control).map(Reply::Bytes),
        "write" | "append" => {
            use std::os::unix::fs::OpenOptionsExt;
            let data =
                bytes(input.ok_or_else(|| JsError::new("invalid_input", "write requires bytes"))?)?;
            let mut options = OpenOptions::new();
            let flag = option
                .get("flag")
                .and_then(Json::as_str)
                .unwrap_or(if method == "append" { "a" } else { "w" });
            options
                .write(true)
                .custom_flags(libc::O_NONBLOCK)
                .create(!flag.starts_with('r'))
                .append(flag.starts_with('a'))
                .truncate(flag.starts_with('w'))
                .create_new(flag.contains('x'))
                .mode(option.get("mode").and_then(Json::as_u64).unwrap_or(0o666) as u32);
            let mut file = options.open(&target).map_err(error)?;
            if !file.metadata().map_err(error)?.is_file() {
                return Err(JsError::new(
                    "invalid_input",
                    "write requires a regular file",
                ));
            }
            for chunk in data.chunks(64 * 1024) {
                control.check()?;
                file.write_all(chunk).map_err(error)?;
            }
            Json::Null
        }
        "exists" => json!(target.try_exists().map_err(error)?),
        "access" => {
            fs::metadata(target).map_err(error)?;
            Json::Null
        }
        "stat" => metadata(fs::metadata(target).map_err(error)?),
        "lstat" => metadata(fs::symlink_metadata(target).map_err(error)?),
        "realpath" => json!(fs::canonicalize(target).map_err(error)?),
        "readlink" => json!(fs::read_link(target).map_err(error)?),
        "readdir" => {
            let mut entries = Vec::new();
            for entry in fs::read_dir(target).map_err(error)?.take(10001) {
                control.check()?;
                if entries.len() == 10000 {
                    return Err(JsError::new(
                        "output_limit",
                        "directory exceeds 10000 entries",
                    ));
                }
                let entry = entry.map_err(error)?;
                let name = entry.file_name().to_string_lossy().into_owned();
                entries.push(if boolean("withFileTypes") {
                    let kind = entry.file_type().map_err(error)?;
                    json!({"name":name,"file":kind.is_file(),"directory":kind.is_dir(),"symlink":kind.is_symlink()})
                } else { json!(name) });
            }
            entries.sort_by(|a, b| {
                a.as_str()
                    .unwrap_or_default()
                    .cmp(b.as_str().unwrap_or_default())
            });
            json!(entries)
        }
        "mkdir" => {
            if boolean("recursive") {
                fs::create_dir_all(target).map_err(error)?;
            } else {
                fs::create_dir(target).map_err(error)?;
            }
            Json::Null
        }
        "unlink" => {
            fs::remove_file(target).map_err(error)?;
            Json::Null
        }
        "rmdir" => {
            fs::remove_dir(target).map_err(error)?;
            Json::Null
        }
        "rm" => {
            let info = fs::symlink_metadata(&target);
            match info {
                Ok(info) if info.is_dir() && boolean("recursive") => {
                    fs::remove_dir_all(target).map_err(error)?
                }
                Ok(info) if info.is_dir() => fs::remove_dir(target).map_err(error)?,
                Ok(_) => fs::remove_file(target).map_err(error)?,
                Err(err) if boolean("force") && err.kind() == std::io::ErrorKind::NotFound => (),
                Err(err) => return Err(error(err)),
            }
            Json::Null
        }
        "rename" => {
            fs::rename(target, path(args, 1, cwd)?).map_err(error)?;
            Json::Null
        }
        "copy" => {
            let data = read(&target, control)?;
            use std::os::unix::fs::OpenOptionsExt;
            let mut destination = OpenOptions::new()
                .write(true)
                .create(true)
                .truncate(true)
                .custom_flags(libc::O_NONBLOCK)
                .open(path(args, 1, cwd)?)
                .map_err(error)?;
            if !destination.metadata().map_err(error)?.is_file() {
                return Err(JsError::new(
                    "invalid_input",
                    "copy requires a regular destination file",
                ));
            }
            for chunk in data.chunks(64 * 1024) {
                control.check()?;
                destination.write_all(chunk).map_err(error)?;
            }
            Json::Null
        }
        "symlink" => {
            std::os::unix::fs::symlink(target, path(args, 1, cwd)?).map_err(error)?;
            Json::Null
        }
        "chmod" => {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(
                target,
                fs::Permissions::from_mode(option.as_u64().unwrap_or(0o666) as u32),
            )
            .map_err(error)?;
            Json::Null
        }
        "truncate" => {
            OpenOptions::new()
                .write(true)
                .open(target)
                .map_err(error)?
                .set_len(option.as_u64().unwrap_or(0))
                .map_err(error)?;
            Json::Null
        }
        "chdir" => {
            if !fs::metadata(&target).map_err(error)?.is_dir() {
                return Err(JsError::new(
                    "ENOTDIR",
                    "working directory must be a directory",
                ));
            }
            *cwd = fs::canonicalize(target).map_err(error)?;
            Json::Null
        }
        _ => {
            return Err(JsError::new(
                "unsupported_api",
                "runtime utility is unavailable",
            ));
        }
    };
    if let Some(index) = effect {
        control.finish_effect(index, "delivered");
    }
    Ok(Reply::Json(result))
}
