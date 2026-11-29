use std::{
    env,
    ffi::{OsStr, OsString},
    fs,
    io::{self, Write},
    os::unix::{
        ffi::OsStrExt,
        fs::{OpenOptionsExt, PermissionsExt},
    },
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::atomic::{AtomicU64, Ordering},
};
pub(crate) type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;
pub(crate) fn require(ok: bool, message: impl Into<String>) -> Result<()> {
    if ok {
        Ok(())
    } else {
        Err(message.into().into())
    }
}
pub(crate) fn capture(command: &mut Command) -> Result<Vec<u8>> {
    let out = command.output()?;
    require(
        out.status.success(),
        format!(
            "{}: {}: {}",
            command.get_program().to_string_lossy(),
            out.status,
            String::from_utf8_lossy(&out.stderr).trim()
        ),
    )?;
    Ok(out.stdout)
}
pub(crate) fn git(root: &Path, args: &[&str]) -> Result<Vec<u8>> {
    capture(Command::new("git").current_dir(root).args(args))
}
pub(crate) fn bounded(program: impl AsRef<OsStr>) -> Command {
    let mut c = Command::new("/usr/bin/timeout");
    c.args(["-f", "-k", "5", "120"]).arg(program);
    c
}
pub(crate) fn line(bytes: Vec<u8>) -> Result<String> {
    Ok(String::from_utf8(bytes)?.trim_end_matches('\n').to_owned())
}
pub(crate) fn which(name: &str) -> Option<PathBuf> {
    env::split_paths(&env::var_os("PATH").unwrap_or_default())
        .map(|p| p.join(name))
        .find(|p| {
            p.metadata()
                .is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
        })
}
// Reuse the system's native JSON decoder for backend-specific metadata.
pub(crate) fn field(json: &[u8], key: &str, ty: &str) -> Result<String> {
    let mut child = bounded("/usr/bin/plutil")
        .args(["-extract", key, "raw", "-expect", ty, "-o", "-", "-"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()?;
    let mut input = child.stdin.take().ok_or("missing plutil stdin")?;
    let write = input.write_all(json);
    drop(input);
    let out = child.wait_with_output()?;
    require(
        out.status.success(),
        format!(
            "invalid backend JSON field {key}: {}",
            String::from_utf8_lossy(&out.stderr)
        ),
    )?;
    write?;
    line(out.stdout)
}
// CommonCrypto is provided by libSystem on macOS. All inputs here are paths or fixed source files.
pub(crate) fn sha(data: &[u8]) -> Result<String> {
    unsafe extern "C" {
        fn CC_SHA256(data: *const std::ffi::c_void, len: u32, md: *mut u8) -> *mut u8;
    }
    let mut digest = [0u8; 32];
    let len = data.len().try_into()?;
    unsafe {
        CC_SHA256(data.as_ptr().cast(), len, digest.as_mut_ptr());
    }
    Ok(digest.iter().map(|b| format!("{b:02x}")).collect())
}
pub(crate) fn quote(value: &str) -> String {
    use std::fmt::Write as _;
    let mut s = String::from("\"");
    for c in value.chars() {
        match c {
            '"' => s.push_str("\\\""),
            '\\' => s.push_str("\\\\"),
            '\n' => s.push_str("\\n"),
            '\r' => s.push_str("\\r"),
            '\t' => s.push_str("\\t"),
            c if c < ' ' => {
                write!(s, "\\u{:04x}", c as u32).unwrap();
            }
            _ => s.push(c),
        }
    }
    s.push('"');
    s
}
pub(crate) fn path_json(p: &Path) -> String {
    quote(&p.to_string_lossy())
}
pub(crate) fn args_json(a: &[OsString]) -> String {
    format!(
        "[{}]",
        a.iter()
            .map(|s| quote(&s.to_string_lossy()))
            .collect::<Vec<_>>()
            .join(",")
    )
}
pub(crate) fn existing_anchor(mut p: &Path) -> Result<&Path> {
    while !p.try_exists()? {
        p = p.parent().ok_or("no existing storage ancestor")?;
    }
    Ok(p)
}
pub(crate) fn resolved(path: &Path) -> Result<PathBuf> {
    if path.try_exists()? {
        return Ok(path.canonicalize()?);
    }
    if path.is_symlink() {
        return Err(format!("Dangling storage link: {}", path.display()).into());
    }
    let parent = path.parent().ok_or("missing path parent")?;
    Ok(resolved(parent)?.join(path.file_name().ok_or("missing path name")?))
}
pub(crate) fn path_from_git(bytes: &[u8]) -> &Path {
    Path::new(OsStr::from_bytes(
        bytes.strip_suffix(b"\n").unwrap_or(bytes),
    ))
}
static COUNTER: AtomicU64 = AtomicU64::new(0);
pub(crate) struct Scratch(pub PathBuf);
impl Scratch {
    pub fn new(parent: &Path) -> Result<Self> {
        use std::os::unix::fs::DirBuilderExt;
        loop {
            let name = format!(
                ".mcu-guard-{}-{}",
                std::process::id(),
                COUNTER.fetch_add(1, Ordering::Relaxed)
            );
            let path = parent.join(name);
            match fs::DirBuilder::new().mode(0o700).create(&path) {
                Ok(()) => return Ok(Self(path)),
                Err(e) if e.kind() == io::ErrorKind::AlreadyExists => continue,
                Err(e) => return Err(e.into()),
            }
        }
    }
}
impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}
pub(crate) fn atomic(path: &Path, bytes: &[u8]) -> Result<()> {
    let tmp = Scratch::new(path.parent().ok_or("missing receipt directory")?)?;
    let p = tmp.0.join("receipt");
    fs::File::options()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&p)?
        .write_all(bytes)?;
    fs::rename(p, path)?;
    Ok(())
}
