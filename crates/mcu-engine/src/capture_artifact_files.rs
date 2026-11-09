//! Directory-relative capture I/O. All identifiers are generated UUIDs.
use super::{ArtifactFileIdentity, CaptureArtifact, IMAGE_BYTES, error};
use crate::EngineError;
use sha2::{Digest, Sha256};
use std::{
    ffi::CString,
    fs::File,
    os::unix::{
        ffi::OsStrExt,
        fs::MetadataExt,
        io::{AsRawFd, FromRawFd},
    },
    path::{Component, Path},
};
use uuid::Uuid;

pub(super) fn lock_new_root(directory: &File) -> Result<File, EngineError> {
    use std::io::Write;
    let name = CString::new("owner.lock").expect("lock name");
    let mut lock = open_at(
        directory,
        &name,
        libc::O_RDWR | libc::O_CREAT | libc::O_EXCL | libc::O_NOFOLLOW | libc::O_CLOEXEC,
        0o600,
    )?;
    lock.write_all(b"MCU-CAPTURE-ARTIFACT-1\n")
        .map_err(io_error)?;
    if unsafe { libc::flock(lock.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } != 0 {
        return Err(io_error(std::io::Error::last_os_error()));
    }
    Ok(lock)
}

/// Recover only this implementation's private, unlocked engine roots. The lock
/// remains open until deletion completes, so live peers are never collected.
pub(super) fn recover_roots(parent: &Path, prefix: &str) -> Result<(), EngineError> {
    use std::io::Read;
    for entry in std::fs::read_dir(parent).map_err(io_error)? {
        let entry = entry.map_err(io_error)?;
        if !entry.file_name().to_string_lossy().starts_with(prefix) {
            continue;
        }
        let path = entry.path();
        let directory = open_directory(&path, false)?;
        let name = CString::new("owner.lock").expect("lock name");
        let lock = open_at(
            &directory,
            &name,
            libc::O_RDWR | libc::O_NOFOLLOW | libc::O_CLOEXEC,
            0,
        );
        let Ok(mut lock) = lock else {
            if std::fs::read_dir(&path).map_err(io_error)?.next().is_none() {
                std::fs::remove_dir(&path).map_err(io_error)?;
                continue;
            }
            return Err(error(
                "capture_artifact_io",
                "orphan capture root lacks its owner marker",
            ));
        };
        if unsafe { libc::flock(lock.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } != 0 {
            continue;
        }
        let mut marker = String::new();
        (&mut lock)
            .take(64)
            .read_to_string(&mut marker)
            .map_err(io_error)?;
        if marker != "MCU-CAPTURE-ARTIFACT-1\n" {
            return Err(error(
                "capture_artifact_io",
                "orphan capture root has an invalid owner marker",
            ));
        }
        let mut ids = Vec::new();
        for child in std::fs::read_dir(&path).map_err(io_error)? {
            let child = child.map_err(io_error)?;
            let name = child.file_name();
            if name == "owner.lock" {
                continue;
            }
            let id = name
                .to_str()
                .and_then(|name| name.strip_suffix(".capture"))
                .and_then(|id| Uuid::parse_str(id).ok())
                .ok_or_else(|| error("capture_artifact_io", "orphan root has unowned contents"))?;
            ids.push(id);
        }
        for id in ids {
            unlink(&directory, id)?;
        }
        if unsafe { libc::unlinkat(directory.as_raw_fd(), name.as_ptr(), 0) } != 0 {
            return Err(io_error(std::io::Error::last_os_error()));
        }
        std::fs::remove_dir(path).map_err(io_error)?;
    }
    Ok(())
}

pub(super) fn io_error(_: std::io::Error) -> EngineError {
    error(
        "capture_artifact_io",
        "private capture file operation failed",
    )
}
pub(super) fn filename(id: Uuid) -> String {
    format!("{id}.capture")
}

fn open_at(directory: &File, name: &CString, flags: i32, mode: u32) -> Result<File, EngineError> {
    // SAFETY: the parent FD remains owned, name is NUL-terminated, and the returned
    // descriptor is immediately transferred to File exactly once.
    let descriptor = unsafe { libc::openat(directory.as_raw_fd(), name.as_ptr(), flags, mode) };
    if descriptor < 0 {
        return Err(io_error(std::io::Error::last_os_error()));
    }
    Ok(unsafe { File::from_raw_fd(descriptor) })
}

/// Open every path component with O_NOFOLLOW. Only the final directory may be created.
pub(super) fn open_directory(path: &Path, create_leaf: bool) -> Result<File, EngineError> {
    if !path.is_absolute() {
        return Err(error(
            "capture_artifact_io",
            "capture root must be absolute",
        ));
    }
    let mut directory = File::open("/").map_err(io_error)?;
    let components = path.components().collect::<Vec<_>>();
    for (index, component) in components.iter().enumerate() {
        let Component::Normal(name) = component else {
            if *component == Component::RootDir {
                continue;
            }
            return Err(error(
                "capture_artifact_io",
                "capture path contains an invalid component",
            ));
        };
        let name = CString::new(name.as_bytes())
            .map_err(|_| error("capture_artifact_io", "capture path contains NUL"))?;
        if create_leaf && index + 1 == components.len() {
            // SAFETY: parent/name are owned and valid. Each engine instance must
            // create a fresh root. Existing files are recovered before this call.
            let result = unsafe { libc::mkdirat(directory.as_raw_fd(), name.as_ptr(), 0o700) };
            if result != 0 {
                return Err(io_error(std::io::Error::last_os_error()));
            }
        }
        directory = open_at(
            &directory,
            &name,
            libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
            0,
        )?;
    }
    directory_identity(&directory)?;
    Ok(directory)
}

pub(super) fn directory_identity(directory: &File) -> Result<ArtifactFileIdentity, EngineError> {
    let metadata = directory.metadata().map_err(io_error)?;
    if !metadata.is_dir()
        || metadata.mode() & 0o777 != 0o700
        || metadata.uid() != unsafe { libc::geteuid() }
    {
        return Err(error(
            "capture_artifact_io",
            "capture directory ownership or mode is invalid",
        ));
    }
    Ok(ArtifactFileIdentity {
        device: metadata.dev(),
        inode: metadata.ino(),
        uid: metadata.uid(),
        length: 0,
    })
}

pub(super) fn create(directory: &File, id: Uuid) -> Result<File, EngineError> {
    let name = CString::new(filename(id)).expect("UUID file name");
    open_at(
        directory,
        &name,
        libc::O_RDWR | libc::O_CREAT | libc::O_EXCL | libc::O_NOFOLLOW | libc::O_CLOEXEC,
        0o600,
    )
}
pub(super) fn open(directory: &File, id: Uuid) -> Result<File, EngineError> {
    let name = CString::new(filename(id)).expect("UUID file name");
    // O_NONBLOCK prevents a substituted FIFO from stalling before fstat rejects it.
    open_at(
        directory,
        &name,
        libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_CLOEXEC,
        0,
    )
}
pub(super) fn file_identity(
    file: &File,
    length: usize,
) -> Result<ArtifactFileIdentity, EngineError> {
    let metadata = file.metadata().map_err(io_error)?;
    if !metadata.is_file()
        || metadata.len() != length as u64
        || length > IMAGE_BYTES
        || metadata.mode() & 0o777 != 0o600
        || metadata.nlink() != 1
        || metadata.uid() != unsafe { libc::geteuid() }
    {
        return Err(error(
            "capture_artifact_unavailable",
            "capture file ownership, size or mode changed",
        ));
    }
    Ok(ArtifactFileIdentity {
        device: metadata.dev(),
        inode: metadata.ino(),
        uid: metadata.uid(),
        length: metadata.len(),
    })
}
pub(super) fn unlink(directory: &File, id: Uuid) -> Result<(), EngineError> {
    let name = CString::new(filename(id)).expect("UUID file name");
    // SAFETY: unlinkat cannot follow the final component, and the parent FD is anchored.
    if unsafe { libc::unlinkat(directory.as_raw_fd(), name.as_ptr(), 0) } == 0
        || std::io::Error::last_os_error().kind() == std::io::ErrorKind::NotFound
    {
        return Ok(());
    }
    Err(io_error(std::io::Error::last_os_error()))
}
pub(super) fn verify_bytes(bytes: &[u8], artifact: &CaptureArtifact) -> Result<(), EngineError> {
    if bytes.len() != artifact.byte_length
        || format!("{:x}", Sha256::digest(bytes)) != artifact.sha256
    {
        return Err(error(
            "capture_artifact_unavailable",
            "capture bytes changed",
        ));
    }
    validate_image(
        bytes,
        &artifact.mime_type,
        artifact.pixel_width,
        artifact.pixel_height,
    )
}

/// Native encoding already validates complete images. Recheck container identity
/// here so a mismatched metadata/body pair is never published or read.
pub(super) fn validate_image(
    bytes: &[u8],
    mime: &str,
    width: u32,
    height: u32,
) -> Result<(), EngineError> {
    let dimensions = match mime {
        "image/png"
            if bytes.len() >= 45
                && bytes.starts_with(b"\x89PNG\r\n\x1a\n")
                && bytes.get(12..16) == Some(b"IHDR")
                && bytes.get(bytes.len() - 12..bytes.len() - 8) == Some(&[0, 0, 0, 0])
                && bytes.get(bytes.len() - 8..bytes.len() - 4) == Some(b"IEND") =>
        {
            Some((
                u32::from_be_bytes(bytes[16..20].try_into().expect("PNG width")),
                u32::from_be_bytes(bytes[20..24].try_into().expect("PNG height")),
            ))
        }
        "image/jpeg" if bytes.starts_with(&[0xff, 0xd8]) && bytes.ends_with(&[0xff, 0xd9]) => {
            jpeg_dimensions(bytes)
        }
        _ => None,
    };
    if bytes.is_empty()
        || bytes.len() > IMAGE_BYTES
        || width == 0
        || height == 0
        || dimensions != Some((width, height))
    {
        return Err(error(
            "invalid_image",
            "encoded capture MIME or dimensions do not match",
        ));
    }
    Ok(())
}

fn jpeg_dimensions(bytes: &[u8]) -> Option<(u32, u32)> {
    let mut offset = 2;
    while offset + 4 <= bytes.len() {
        if bytes[offset] != 0xff {
            return None;
        }
        while bytes.get(offset) == Some(&0xff) {
            offset += 1;
        }
        let marker = *bytes.get(offset)?;
        offset += 1;
        if marker == 0xda || marker == 0xd9 {
            return None;
        }
        if marker == 0x01 || (0xd0..=0xd7).contains(&marker) {
            continue;
        }
        let length = usize::from(u16::from_be_bytes(
            bytes.get(offset..offset + 2)?.try_into().ok()?,
        ));
        if length < 2 || offset.checked_add(length)? > bytes.len() {
            return None;
        }
        if matches!(marker, 0xc0..=0xc2) {
            if length < 8 {
                return None;
            }
            let height = u16::from_be_bytes(bytes.get(offset + 3..offset + 5)?.try_into().ok()?);
            let width = u16::from_be_bytes(bytes.get(offset + 5..offset + 7)?.try_into().ok()?);
            return Some((u32::from(width), u32::from(height)));
        }
        offset += length;
    }
    None
}
