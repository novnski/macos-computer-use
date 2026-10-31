//! Execute authenticated bytes from a private snapshot, never a later bundle-path lookup.
use crate::{EngineError, recovery_attestation::RecoveryHelperIdentity};
use sha2::{Digest, Sha256};
use std::{
    fs::File,
    io::{Read, Write},
    path::{Path, PathBuf},
};

pub(crate) struct VerifiedRecoveryHelper {
    path: PathBuf,
    directory: PathBuf,
    file: Option<File>,
    cleaned: bool,
}
fn failure() -> EngineError {
    crate::perception::error(
        "session_recovery_untrusted",
        "Recovery helper bytes, signature or private snapshot could not be verified",
    )
}
impl VerifiedRecoveryHelper {
    pub fn path(&self) -> &Path {
        &self.path
    }
    pub fn cleanup(mut self) -> Result<(), EngineError> {
        self.file.take();
        remove_if_present(&self.path, false)?;
        remove_if_present(&self.directory, true)?;
        if self.path.symlink_metadata().is_ok() || self.directory.symlink_metadata().is_ok() {
            return Err(failure());
        }
        self.cleaned = true;
        Ok(())
    }
}
impl Drop for VerifiedRecoveryHelper {
    fn drop(&mut self) {
        if !self.cleaned {
            self.file.take();
            let _ = remove_if_present(&self.path, false);
            let _ = remove_if_present(&self.directory, true);
        }
    }
}
fn remove_if_present(path: &Path, directory: bool) -> Result<(), EngineError> {
    let result = if directory {
        std::fs::remove_dir(path)
    } else {
        std::fs::remove_file(path)
    };
    match result {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(_) => Err(failure()),
    }
}
pub(crate) fn prepare(
    identity: &RecoveryHelperIdentity,
) -> Result<VerifiedRecoveryHelper, EngineError> {
    use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt, PermissionsExt};
    let mut source = std::fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(&identity.path)
        .map_err(|_| failure())?;
    let before = source.metadata().map_err(|_| failure())?;
    // SAFETY: geteuid is a read-only scalar query.
    let uid = unsafe { libc::geteuid() };
    if !before.is_file()
        || before.nlink() != 1
        || before.len() != identity.bytes
        || !(before.uid() == uid || before.uid() == 0)
        || before.mode() & 0o022 != 0
    {
        return Err(failure());
    }
    let base = std::env::temp_dir().canonicalize().map_err(|_| failure())?;
    let directory = base.join(format!("mcu-recovery-{}", uuid::Uuid::new_v4()));
    std::fs::DirBuilder::new()
        .mode(0o700)
        .create(&directory)
        .map_err(|_| failure())?;
    let path = directory.join("mcu-browser-host");
    let mut verified = VerifiedRecoveryHelper {
        path,
        directory,
        file: None,
        cleaned: false,
    };
    let mut output = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW)
        .open(&verified.path)
        .map_err(|_| failure())?;
    let mut digest = Sha256::new();
    let mut count = 0_u64;
    let mut buffer = [0_u8; 65536];
    loop {
        let read = source.read(&mut buffer).map_err(|_| failure())?;
        if read == 0 {
            break;
        }
        count = count.checked_add(read as u64).ok_or_else(failure)?;
        if count > identity.bytes {
            return Err(failure());
        }
        digest.update(&buffer[..read]);
        output.write_all(&buffer[..read]).map_err(|_| failure())?;
    }
    let after = source.metadata().map_err(|_| failure())?;
    if count != identity.bytes
        || format!("{:x}", digest.finalize()) != identity.sha256
        || (
            before.dev(),
            before.ino(),
            before.len(),
            before.mtime(),
            before.mtime_nsec(),
        ) != (
            after.dev(),
            after.ino(),
            after.len(),
            after.mtime(),
            after.mtime_nsec(),
        )
    {
        return Err(failure());
    }
    output
        .set_permissions(std::fs::Permissions::from_mode(0o500))
        .map_err(|_| failure())?;
    output.sync_all().map_err(|_| failure())?;
    drop(output);
    File::open(&verified.directory)
        .and_then(|file| file.sync_all())
        .map_err(|_| failure())?;
    crate::recovery_attestation::verify_signature(&verified.path, &identity.signer_team)?;
    verified.file = Some(
        std::fs::OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW)
            .open(&verified.path)
            .map_err(|_| failure())?,
    );
    Ok(verified)
}
