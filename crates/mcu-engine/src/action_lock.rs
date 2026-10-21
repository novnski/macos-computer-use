use crate::EngineError;

#[cfg(target_os = "macos")]
pub struct ActionLock(std::fs::File);

#[cfg(target_os = "macos")]
impl ActionLock {
    pub fn acquire() -> Result<Self, EngineError> {
        use std::os::{
            fd::AsRawFd,
            unix::fs::{MetadataExt, OpenOptionsExt},
        };
        // A fixed per-UID path coordinates app-owned and embedded engines even when their
        // TMPDIR environments differ. Refuse substituted links, foreign owners and non-files.
        let path = std::path::Path::new("/private/tmp")
            .join(format!("macos-computer-use-rust-action-{}.lock", unsafe {
                libc::getuid()
            }));
        let file = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC)
            .open(path)
            .map_err(|error| EngineError::ActionLockUnavailable(error.to_string()))?;
        let metadata = file
            .metadata()
            .map_err(|error| EngineError::ActionLockUnavailable(error.to_string()))?;
        if !metadata.is_file()
            || metadata.uid() != unsafe { libc::getuid() }
            || metadata.nlink() != 1
            || metadata.mode() & 0o077 != 0
        {
            return Err(EngineError::ActionLockUnavailable(
                "unsafe lock file".to_string(),
            ));
        }
        let result = unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) };
        if result != 0 {
            let error = std::io::Error::last_os_error();
            return if matches!(error.raw_os_error(), Some(libc::EWOULDBLOCK)) {
                Err(EngineError::ActionBusy)
            } else {
                Err(EngineError::ActionLockUnavailable(error.to_string()))
            };
        }
        Ok(Self(file))
    }
}

#[cfg(target_os = "macos")]
impl Drop for ActionLock {
    fn drop(&mut self) {
        use std::os::fd::AsRawFd;
        let _ = unsafe { libc::flock(self.0.as_raw_fd(), libc::LOCK_UN) };
    }
}

#[cfg(not(target_os = "macos"))]
pub struct ActionLock;

#[cfg(not(target_os = "macos"))]
impl ActionLock {
    pub fn acquire() -> Result<Self, EngineError> {
        Err(EngineError::UnsupportedPlatform)
    }
}
