use super::{CaptureArtifactLease, error, files};
use crate::EngineError;
use std::io::Read;

/// The caller releases the engine lease even if this fails, then revalidates the
/// same lease/policy immediately before publishing successful bytes.
pub fn read_capture_artifact(lease: &CaptureArtifactLease) -> Result<Vec<u8>, EngineError> {
    let parent = lease
        .path
        .parent()
        .ok_or_else(|| error("capture_artifact_unavailable", "invalid capture directory"))?;
    let directory = files::open_directory(parent, false)?;
    if files::directory_identity(&directory)? != lease.directory
        || lease.path.file_name()
            != Some(std::ffi::OsStr::new(&files::filename(
                lease.artifact.artifact_id,
            )))
    {
        return Err(error(
            "capture_artifact_unavailable",
            "capture directory identity changed",
        ));
    }
    let mut file = files::open(&directory, lease.artifact.artifact_id)?;
    if files::file_identity(&file, lease.artifact.byte_length)? != lease.file {
        return Err(error(
            "capture_artifact_unavailable",
            "capture file identity changed",
        ));
    }
    let mut bytes = Vec::with_capacity(lease.artifact.byte_length);
    (&mut file)
        .take(lease.artifact.byte_length as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(files::io_error)?;
    files::verify_bytes(&bytes, &lease.artifact)?;
    if files::file_identity(&file, lease.artifact.byte_length)? != lease.file {
        return Err(error(
            "capture_artifact_unavailable",
            "capture file changed during read",
        ));
    }
    Ok(bytes)
}
