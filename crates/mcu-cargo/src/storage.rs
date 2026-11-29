use crate::util::{self, Result};
use std::{
    ffi::OsStr,
    fs, io,
    os::unix::{ffi::OsStrExt, fs::MetadataExt},
    path::{Path, PathBuf},
};
pub const GIB: u64 = 1 << 30;
pub const LIMIT: u64 = 32 * GIB;
pub const CACHE_LIMIT: u64 = 8 * GIB;

pub fn size(root: &Path) -> Result<u64> {
    let initial = match fs::symlink_metadata(root) {
        Ok(m) => m,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(0),
        Err(e) => return Err(e.into()),
    };
    util::require(
        !initial.is_symlink(),
        format!("Refusing symlink storage: {}", root.display()),
    )?;
    let mut bytes = 0u64;
    let mut pending = vec![root.to_owned()];
    while let Some(dir) = pending.pop() {
        let children = match fs::read_dir(&dir) {
            Ok(entries) => entries,
            Err(e) if dir != root && e.kind() == io::ErrorKind::NotFound => continue,
            Err(e) => return Err(e.into()),
        };
        for entry in children {
            let entry = match entry {
                Ok(e) => e,
                Err(e) if e.kind() == io::ErrorKind::NotFound => continue,
                Err(e) => return Err(e.into()),
            };
            let path = entry.path();
            let m = match fs::symlink_metadata(&path) {
                Ok(m) => m,
                Err(e) if e.kind() == io::ErrorKind::NotFound => continue,
                Err(e) => return Err(e.into()),
            };
            if m.is_symlink() {
                continue;
            }
            bytes = bytes
                .checked_add(m.size().max(m.blocks() * 512))
                .ok_or("storage size overflow")?;
            if m.is_dir() {
                pending.push(path);
            }
        }
    }
    // An initially present root disappearing must not turn into a smaller successful sample.
    let final_root = fs::symlink_metadata(root)?;
    util::require(
        !final_root.is_symlink()
            && initial.dev() == final_root.dev()
            && initial.ino() == final_root.ino(),
        "storage root changed during accounting",
    )?;
    Ok(bytes)
}

// Darwin arm64 statvfs, as declared by the platform SDK's sys/statvfs.h.
fn disk(path: &Path) -> Result<(u64, u64)> {
    use std::{ffi::CString, mem::MaybeUninit};
    #[repr(C)]
    struct Stat {
        bsize: u64,
        frsize: u64,
        blocks: u32,
        bfree: u32,
        bavail: u32,
        files: u32,
        ffree: u32,
        favail: u32,
        fsid: u64,
        flags: u64,
        namemax: u64,
    }
    unsafe extern "C" {
        fn statvfs(p: *const std::ffi::c_char, s: *mut Stat) -> i32;
    }
    let path = CString::new(path.as_os_str().as_bytes())?;
    let mut s = MaybeUninit::uninit();
    if unsafe { statvfs(path.as_ptr(), s.as_mut_ptr()) } != 0 {
        return Err(io::Error::last_os_error().into());
    }
    let s = unsafe { s.assume_init() };
    Ok((
        s.frsize * u64::from(s.blocks),
        s.frsize * u64::from(s.bavail),
    ))
}
pub struct Stores {
    pub root: PathBuf,
    pub common: PathBuf,
    pub cache: PathBuf,
    pub shared: PathBuf,
    pub project_shared: Option<PathBuf>,
    pub reserve: u64,
}
pub struct Snapshot {
    pub json: String,
    pub used: u64,
    pub free: u64,
    pub floor: u64,
}
impl Stores {
    pub fn snapshot(&self, full: bool) -> Result<Snapshot> {
        let mut rows = Vec::new();
        let mut used = 0;
        let tree = util::git(&self.root, &["worktree", "list", "--porcelain", "-z"])?;
        for field in tree.split(|&b| b == 0) {
            if let Some(p) = field.strip_prefix(b"worktree ") {
                for sub in ["target", "build/swift-cache"] {
                    let path = Path::new(OsStr::from_bytes(p)).join(sub);
                    let bytes = size(&path)?;
                    used += bytes;
                    rows.push(format!(
                        r#"{{"path":{},"bytes":{bytes}}}"#,
                        util::path_json(&path)
                    ));
                }
            }
        }
        let cache = size(&self.cache)?;
        used += cache;
        let shared = if full {
            Some(size(&self.shared)?)
        } else {
            None
        };
        rows.push(format!(
            r#"{{"path":{},"bytes":{},"shared":true}}"#,
            util::path_json(&self.shared),
            shared.map_or("null".into(), |n| n.to_string())
        ));
        rows.push(format!(
            r#"{{"path":{},"bytes":{cache}}}"#,
            util::path_json(&self.cache)
        ));
        let total = shared.map_or("null".into(), |n| (used + n).to_string());
        if let Some(p) = &self.project_shared {
            used += size(p)?;
        }
        let (a, af) = disk(&self.root)?;
        let (_, bf) = disk(util::existing_anchor(&self.shared)?)?;
        let (c, cf) = disk(util::existing_anchor(&self.cache)?)?;
        let floor = (50 * GIB).min(a / 10).min(c / 10);
        let free = af.min(bf).min(cf);
        let project = self
            .project_shared
            .as_deref()
            .map_or("null".into(), util::path_json);
        let backend = if self.project_shared.is_some() {
            "huacnlee/cargo"
        } else {
            "legacy"
        };
        Ok(Snapshot {
            used,
            free,
            floor,
            json: format!(
                r#"{{"paths":[{}],"totalBytes":{total},"projectBytes":{used},"projectSharedPath":{project},"backend":"{backend}","freeBytes":{free},"limitBytes":{LIMIT},"reservationBytes":{},"freeFloorBytes":{floor},"cacheLimitBytes":{CACHE_LIMIT}}}"#,
                rows.join(","),
                self.reserve
            ),
        })
    }
}
