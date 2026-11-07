//! Private run directories, request files and bounded output text for structured actions.
use super::*;

/// A private (0700) temporary directory, removed with its contents when dropped.
pub(super) struct Directory(pub(super) PathBuf);
impl Directory {
    pub(super) fn new(prefix: &str) -> Result<Self, EngineError> {
        use std::os::unix::fs::DirBuilderExt;
        let path = std::env::temp_dir().join(format!("mcu-{prefix}-{}", uuid::Uuid::new_v4()));
        fs::DirBuilder::new()
            .mode(0o700)
            .create(&path)
            .map_err(io)?;
        Ok(Self(path))
    }
}
impl Drop for Directory {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}
/// Creates a new owner-only (0600) file; an existing path is never overwritten.
pub(super) fn write_private(path: &Path, bytes: &[u8]) -> Result<(), EngineError> {
    use std::{io::Write, os::unix::fs::OpenOptionsExt};
    let mut file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(path)
        .map_err(io)?;
    file.write_all(bytes).map_err(io)
}
/// The longest valid UTF-8 prefix within `limit` bytes, and whether it was cut.
pub(super) fn utf8(bytes: &[u8], limit: usize) -> Option<(String, bool)> {
    let mut end = bytes.len().min(limit);
    for _ in 0..4 {
        if let Ok(text) = std::str::from_utf8(&bytes[..end]) {
            return Some((text.into(), bytes.len() > end));
        }
        if bytes.len() <= limit || end == 0 {
            break;
        }
        end -= 1;
    }
    None
}
