use super::{EngineError, failure};
use std::{
    fs::{self, File, OpenOptions},
    os::{
        fd::AsRawFd,
        unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt, PermissionsExt},
    },
    path::PathBuf,
};

fn root() -> Result<PathBuf, EngineError> {
    root_for(None)
}
fn root_for(directory: Option<&str>) -> Result<PathBuf, EngineError> {
    let requested = if let Some(directory) = directory {
        let path = PathBuf::from(directory);
        if !path.is_absolute() || directory.len() > 4096 || directory.contains('\0') {
            return Err(failure(
                "invalid_input",
                "Recording directory must be an absolute bounded path",
            ));
        }
        fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(&path)
            .map_err(io)?;
        let metadata = fs::symlink_metadata(&path).map_err(io)?;
        if !metadata.is_dir() || metadata.uid() != unsafe { libc::geteuid() } {
            return Err(failure(
                "recording_storage_failed",
                "Recording destination must be a directory owned by this user",
            ));
        }
        Some(
            path.canonicalize()
                .map_err(io)?
                .join("macos-computer-use-recordings"),
        )
    } else {
        None
    };
    let base = requested
        .or_else(|| std::env::var_os("MACOS_COMPUTER_USE_RECORDING_DIRECTORY").map(PathBuf::from))
        .or_else(|| {
            std::env::var_os("HOME").map(|home| {
                PathBuf::from(home)
                    .join("Library/Application Support/macos-computer-use/recordings-rust")
            })
        })
        .ok_or_else(|| {
            failure(
                "recording_storage_failed",
                "No private recording directory is configured",
            )
        })?;
    fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(&base)
        .map_err(io)?;
    let metadata = fs::symlink_metadata(&base).map_err(io)?;
    // Do not chmod a caller-selected directory or follow a final-component symlink.
    if !metadata.is_dir()
        || metadata.uid() != unsafe { libc::geteuid() }
        || metadata.mode() & 0o077 != 0
    {
        return Err(failure(
            "recording_storage_failed",
            "Recording directory must be owned by this user, private (0700), and not a symlink",
        ));
    }
    base.canonicalize().map_err(io)
}
fn io(_: std::io::Error) -> EngineError {
    failure(
        "recording_storage_failed",
        "Private recording storage operation failed",
    )
}

fn recording_filename(label: Option<&str>) -> String {
    let mut stem = String::new();
    for character in label
        .unwrap_or("recording")
        .chars()
        .filter(|character| character.is_alphanumeric() || ['-', '_'].contains(character))
        .take(80)
    {
        if stem.len() + character.len_utf8() > 180 {
            break;
        }
        stem.push(character);
    }
    if stem.is_empty() {
        stem = "recording".into();
    }
    format!("{stem}.mp4")
}
pub(super) struct Output {
    pub partial: PathBuf,
    pub final_path: PathBuf,
    _lock: File,
}
impl Output {
    pub fn new(
        id: &str,
        directory: Option<&str>,
        label: Option<&str>,
    ) -> Result<Self, EngineError> {
        let root = root_for(directory)?;
        recover_root(&root)?;
        let registry_lock = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW)
            .open(root.join("storage.lock"))
            .map_err(io)?;
        if unsafe { libc::flock(registry_lock.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } != 0 {
            return Err(failure(
                "recording_storage_busy",
                "Another recording is reserving private storage; no recording was started",
            ));
        }
        // Bound both retained directory entries and recovery work. Completed media is user-owned:
        // never delete it to make room. One extra entry is this root's storage lock.
        if fs::read_dir(&root).map_err(io)?.take(514).count() > 512 {
            return Err(failure(
                "recording_storage_capacity",
                "The private root retains 512 recording directories; move completed artifacts before starting another",
            ));
        }
        let directory = root.join(id);
        fs::DirBuilder::new()
            .mode(0o700)
            .create(&directory)
            .map_err(io)?;
        let lock = OpenOptions::new()
            .read(true)
            .write(true)
            .create_new(true)
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW)
            .open(directory.join("owner.lock"))
            .map_err(io)?;
        if unsafe { libc::flock(lock.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } != 0 {
            return Err(io(std::io::Error::last_os_error()));
        }
        Ok(Self {
            partial: directory.join("recording.partial.mp4"),
            final_path: directory.join(recording_filename(label)),
            _lock: lock,
        })
    }
    pub fn bytes(&self) -> u64 {
        fs::metadata(&self.partial).map_or(0, |value| value.len())
    }
    pub fn make_private(&self) -> Result<(), EngineError> {
        fs::set_permissions(&self.partial, fs::Permissions::from_mode(0o600)).map_err(io)
    }
    pub fn flush(&self, max_bytes: u64) -> Result<u64, EngineError> {
        self.make_private()?;
        let bytes = self.bytes();
        if bytes == 0 || bytes > max_bytes {
            return Err(failure(
                "recording_byte_limit",
                "Finalized recording exceeds its byte bound or is empty; no output was published",
            ));
        }
        // A generated 0700 directory owns both names. A hard link publishes without replacing.
        let file = File::open(&self.partial).map_err(io)?;
        file.sync_all().map_err(io)?;
        Ok(bytes)
    }
    /// Only the no-replace link is committed while holding the session cancellation fence.
    pub fn commit(&self) -> Result<(), EngineError> {
        fs::hard_link(&self.partial, &self.final_path).map_err(io)?;
        Ok(())
    }
    pub fn cleanup_published(&self) {
        // The link is the commit point: a valid published video must not be reported as failed
        // merely because post-publication partial cleanup or directory syncing failed. Drop and
        // startup recovery can retry only the redundant partial; they never remove this final.
        let _ = fs::remove_file(&self.partial);
        let _ = File::open(self.final_path.parent().unwrap())
            .and_then(|directory| directory.sync_all());
    }
}
impl Drop for Output {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.partial);
    }
}

/// Remove only abandoned generated partial files, never completed videos or arbitrary user files.
/// flock distinguishes an active writer in another process from a process that crashed.
pub(super) fn recover() -> Result<(), EngineError> {
    recover_root(&root()?)
}
fn recover_root(root: &std::path::Path) -> Result<(), EngineError> {
    for entry in fs::read_dir(root).map_err(io)?.take(513).flatten() {
        if uuid::Uuid::parse_str(&entry.file_name().to_string_lossy()).is_err() {
            continue;
        }
        let directory = entry.path();
        let Ok(metadata) = fs::symlink_metadata(&directory) else {
            continue;
        };
        if !metadata.is_dir()
            || metadata.uid() != unsafe { libc::geteuid() }
            || metadata.mode() & 0o077 != 0
        {
            continue;
        }
        let Ok(lock) = OpenOptions::new()
            .read(true)
            .write(true)
            .custom_flags(libc::O_NOFOLLOW)
            .open(directory.join("owner.lock"))
        else {
            continue;
        };
        if unsafe { libc::flock(lock.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } == 0 {
            let partial = directory.join("recording.partial.mp4");
            if fs::symlink_metadata(&partial)
                .is_ok_and(|value| value.is_file() && value.uid() == unsafe { libc::geteuid() })
            {
                fs::remove_file(partial).map_err(io)?;
            }
        }
    }
    Ok(())
}
