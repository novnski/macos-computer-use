//! File handling of the offline iteration controller: bounded regular-file inputs, immutable
//! artifacts published by hard link, and the paths a state checkpoint may not replace.
use super::js::{self, Json};
use super::value::{self, Outcome};
use std::{
    fs,
    io::{self, Read, Write},
    os::unix::fs::OpenOptionsExt,
};

const MAX_INPUT_BYTES: u64 = 16 * 1024 * 1024;

/// The analysis bundle. A state file may not replace any of these.
pub const BUNDLE_NAMES: [&str; 5] = [
    "analysis.json",
    "dashboard.md",
    "issues.json",
    "issues.md",
    "manifest.json",
];

/// A file system failure in the wording Node gives it: `CODE: text, call 'path'`.
pub fn failure(error: &io::Error, call: &str, path: &str) -> String {
    let (code, text) = match error.raw_os_error() {
        Some(libc::ENOENT) => ("ENOENT", "no such file or directory"),
        Some(libc::EACCES) => ("EACCES", "permission denied"),
        Some(libc::EEXIST) => ("EEXIST", "file already exists"),
        Some(libc::ENOTDIR) => ("ENOTDIR", "not a directory"),
        Some(libc::EISDIR) => ("EISDIR", "illegal operation on a directory"),
        Some(libc::ELOOP) => ("ELOOP", "too many symbolic links encountered"),
        Some(libc::ENAMETOOLONG) => ("ENAMETOOLONG", "name too long"),
        Some(libc::EPERM) => ("EPERM", "operation not permitted"),
        Some(libc::ENOTEMPTY) => ("ENOTEMPTY", "directory not empty"),
        _ => return format!("{error}, {call} '{path}'"),
    };
    format!("{code}: {text}, {call} '{path}'")
}

/// A reference to exact input bytes: `{ path, sha256 }`.
pub fn reference(path: &str, sha256: &str) -> Json {
    value::object(vec![
        ("path", Json::string(path)),
        ("sha256", Json::string(sha256)),
    ])
}

pub struct Loaded {
    pub text: String,
    pub path: String,
    pub sha256: String,
}

impl Loaded {
    pub fn reference(&self) -> Json {
        reference(&self.path, &self.sha256)
    }
}

/// Reads one input: a regular file, not a symlink, at most 16 MiB, strict UTF-8. With
/// `complete_lines_only` the text ends at the last newline. The hash covers every byte read.
pub fn load(file: &str, complete_lines_only: bool) -> Outcome<Loaded> {
    let info = fs::symlink_metadata(file).map_err(|error| failure(&error, "lstat", file))?;
    value::need(
        info.file_type().is_file(),
        &format!("input must be a regular file: {file}"),
    )?;
    let too_large = format!("input exceeds {MAX_INPUT_BYTES} bytes: {file}");
    value::need(info.len() <= MAX_INPUT_BYTES, &too_large)?;
    let mut bytes = Vec::new();
    fs::File::open(file)
        .and_then(|mut source| source.read_to_end(&mut bytes))
        .map_err(|error| failure(&error, "open", file))?;
    value::need(bytes.len() as u64 <= MAX_INPUT_BYTES, &too_large)?;
    let end = if complete_lines_only {
        bytes
            .iter()
            .rposition(|byte| *byte == b'\n')
            .map_or(0, |at| at + 1)
    } else {
        bytes.len()
    };
    let text = std::str::from_utf8(&bytes[..end])
        .map_err(|_| "The encoded data was not valid for encoding utf-8".to_owned())?
        .to_owned();
    Ok(Loaded {
        text,
        path: file.to_owned(),
        sha256: value::hash(&bytes),
    })
}

/// `JSON.parse` with the controller's prefix for a syntax error.
pub fn parse(text: &str) -> Outcome<Json> {
    js::parse(text).map_err(|error| format!("JSON Parse error: {error}"))
}

pub fn json_input(file: &str) -> Outcome<(Json, Loaded)> {
    let loaded = load(file, false)?;
    Ok((parse(&loaded.text)?, loaded))
}

/// A version 4 UUID for a temporary file name.
fn uuid() -> String {
    let mut bytes = [0u8; 16];
    let filled =
        fs::File::open("/dev/urandom").and_then(|mut source| source.read_exact(&mut bytes));
    if filled.is_err() {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0, |time| time.as_nanos());
        bytes = (nanos ^ (u128::from(std::process::id()) << 64)).to_be_bytes();
    }
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    let hex = hex::encode(bytes);
    format!(
        "{}-{}-{}-{}-{}",
        &hex[..8],
        &hex[8..12],
        &hex[12..16],
        &hex[16..20],
        &hex[20..]
    )
}

/// Creates a new private file. Fails when the name exists.
pub fn write_new(file: &str, bytes: &[u8]) -> io::Result<()> {
    let mut target = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(file)?;
    target.write_all(bytes)
}

pub fn temporary(file: &str) -> String {
    format!("{file}.{}.tmp", uuid())
}

/// Publishes an artifact that is never replaced. An interrupted write cannot leave a partial
/// final file: the bytes go to a temporary file that is then hard-linked into place. With
/// `allow_identical`, an existing regular file with the same bytes counts as published.
pub fn immutable(file: &str, text: &str, allow_identical: bool) -> Outcome<()> {
    let bytes = js::encoded(text).into_bytes();
    let folder = value::dirname(file);
    fs::create_dir_all(&folder).map_err(|error| failure(&error, "mkdir", &folder))?;
    let temp = temporary(file);
    let published = write_new(&temp, &bytes)
        .map_err(|error| failure(&error, "open", &temp))
        .and_then(|()| match fs::hard_link(&temp, file) {
            Ok(()) => Ok(()),
            Err(error) => {
                let identical = allow_identical
                    && error.kind() == io::ErrorKind::AlreadyExists
                    && fs::symlink_metadata(file).is_ok_and(|info| info.file_type().is_file())
                    && fs::read(file).is_ok_and(|existing| existing == bytes);
                value::need(
                    identical,
                    &format!("refusing to replace immutable artifact: {file}"),
                )
            }
        });
    let _ = fs::remove_file(&temp);
    published
}

/// Where a path will be once it exists: the real path of its nearest existing ancestor plus
/// the names below it.
fn prospective(cwd: &str, file: &str) -> Outcome<String> {
    match fs::canonicalize(file) {
        Ok(real) => Ok(real.to_string_lossy().into_owned()),
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            let parent = prospective(cwd, &value::dirname(file))?;
            Ok(value::resolve(cwd, &[&parent, value::basename(file)]))
        }
        Err(error) => Err(failure(&error, "realpath", file)),
    }
}

/// Refuses a state path that is an input or a bundle artifact, and an output folder that is
/// the state file, lies below it, or lies inside the state lock.
pub fn guard_state_paths(
    cwd: &str,
    file: &str,
    inputs: &[String],
    output: Option<&str>,
) -> Outcome<()> {
    let state = prospective(cwd, file)?;
    let mut protected: Vec<String> = inputs.to_vec();
    if let Some(folder) = output {
        protected.extend(
            BUNDLE_NAMES
                .iter()
                .map(|name| value::resolve(cwd, &[folder, name])),
        );
    }
    let mut resolved = Vec::new();
    for path in &protected {
        resolved.push(prospective(cwd, path)?);
    }
    value::need(
        !resolved.contains(&state),
        "state cannot replace an input or immutable bundle artifact",
    )?;
    if let Some(folder) = output {
        let folder = prospective(cwd, folder)?;
        value::need(
            folder != state && !folder.starts_with(&format!("{state}/")),
            "analysis output cannot use the state file as a directory",
        )?;
        let lock = prospective(cwd, &format!("{file}.lock"))?;
        value::need(
            folder != lock && !folder.starts_with(&format!("{lock}/")),
            "analysis output cannot be inside the state lock",
        )?;
    }
    Ok(())
}
