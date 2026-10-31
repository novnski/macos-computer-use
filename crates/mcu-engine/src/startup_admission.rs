//! The installed app and transactional installer share one permanent parent lock.
//! Pin the main mapped executable before waiting; a replaced pathname is not loaded identity.
use crate::EngineError;
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::fs::File;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::Duration;

struct PinnedExecutable {
    path: PathBuf,
    // Retain the original vnode even if installation renames/unlinks its old bundle.
    _file: File,
    identity: FileIdentity,
    sha256: String,
    mapped: Option<StartupMappedImageEvidence>,
    recovery_helper: Result<crate::recovery_attestation::RecoveryHelperIdentity, String>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StartupMappedImageEvidence {
    pub device: u64,
    pub inode: u64,
    pub kernel_reply_bytes: usize,
    pub expected_struct_bytes: usize,
    pub region_info_bytes: usize,
    pub vnode_info_bytes: usize,
    pub vnode_info_path_bytes: usize,
    pub vnode_stat_bytes: usize,
    pub vnode_offset: usize,
    pub vnode_path_offset: usize,
    pub region_contains_header: bool,
    pub loaded_header_bytes: usize,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StartupPinnedImageEvidence {
    pub device: u64,
    pub inode: u64,
    pub sha256: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StartupInstallLockEvidence {
    pub path: PathBuf,
    pub device: u64,
    pub inode: u64,
    pub uid: u32,
    pub mode: u32,
    pub links: u64,
    pub held_shared: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StartupAdmissionEvidence {
    pub mapped: Option<StartupMappedImageEvidence>,
    pub pinned: StartupPinnedImageEvidence,
    pub install_lock: Option<StartupInstallLockEvidence>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct FileIdentity {
    device: u64,
    inode: u64,
    bytes: u64,
    modified_seconds: i64,
    modified_nanoseconds: i64,
}

fn failure(code: &str, message: &str) -> EngineError {
    crate::perception::error(code, message)
}

#[cfg(unix)]
fn file_identity(file: &File) -> Result<FileIdentity, EngineError> {
    use std::os::unix::fs::MetadataExt;
    let metadata = file.metadata().map_err(|_| {
        failure(
            "startup_identity_unavailable",
            "Cannot read executable descriptor identity",
        )
    })?;
    if !metadata.is_file() {
        return Err(failure(
            "startup_identity_unavailable",
            "The executable descriptor is not a regular file",
        ));
    }
    Ok(FileIdentity {
        device: metadata.dev(),
        inode: metadata.ino(),
        bytes: metadata.len(),
        modified_seconds: metadata.mtime(),
        modified_nanoseconds: metadata.mtime_nsec(),
    })
}

#[cfg(unix)]
fn open_executable(path: &Path) -> Result<File, EngineError> {
    use std::os::unix::fs::OpenOptionsExt;
    std::fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW)
        .open(path)
        .map_err(|_| {
            failure(
                "startup_identity_unavailable",
                "Cannot open the executable without following a final symlink",
            )
        })
}

fn hash_executable(file: &mut File) -> Result<String, EngineError> {
    let mut digest = Sha256::new();
    let mut buffer = [0_u8; 65_536];
    loop {
        let count = file.read(&mut buffer).map_err(|_| {
            failure(
                "startup_identity_unavailable",
                "Cannot stream executable identity",
            )
        })?;
        if count == 0 {
            break;
        }
        digest.update(&buffer[..count]);
    }
    Ok(format!("{:x}", digest.finalize()))
}

#[cfg(target_os = "macos")]
fn mapped_executable_vnode() -> Result<StartupMappedImageEvidence, EngineError> {
    // Public <mach-o/loader.h> mach_header_64. Declare the tiny ABI here rather
    // than libc's deprecated Mach bindings; the independent SDK fixture verifies32B.
    #[repr(C)]
    struct MachHeader64 {
        magic: u32,
        cpu_type: i32,
        cpu_subtype: i32,
        file_type: u32,
        commands: u32,
        command_bytes: u32,
        flags: u32,
        reserved: u32,
    }
    const _: () = assert!(size_of::<MachHeader64>() == 32);
    #[link(name = "System")]
    unsafe extern "C" {
        fn _dyld_get_image_header(index: u32) -> *const MachHeader64;
    }
    // Public ABI: <sys/proc_info.h> proc_regioninfo/proc_regionwithpathinfo and
    // PROC_PIDREGIONPATHINFO (8); <mach-o/dyld.h> image zero is the loaded executable.
    // libc already owns vnode_info_path/vinfo_stat, including platform field widths.
    #[repr(C)]
    struct RegionInfo {
        protection: u32,
        max_protection: u32,
        inheritance: u32,
        flags: u32,
        offset: u64,
        behavior: u32,
        user_wired_count: u32,
        user_tag: u32,
        pages_resident: u32,
        pages_shared_now_private: u32,
        pages_swapped_out: u32,
        pages_dirtied: u32,
        ref_count: u32,
        shadow_depth: u32,
        share_mode: u32,
        private_pages_resident: u32,
        shared_pages_resident: u32,
        obj_id: u32,
        depth: u32,
        address: u64,
        size: u64,
    }
    #[repr(C)]
    struct RegionWithPath {
        region: RegionInfo,
        vnode: libc::vnode_info_path,
    }
    const _: () = assert!(size_of::<RegionInfo>() == 96);
    const _: () = assert!(size_of::<libc::vinfo_stat>() == 136);
    const _: () = assert!(size_of::<libc::vnode_info>() == 152);
    const _: () = assert!(size_of::<libc::vnode_info_path>() == 1176);
    const _: () = assert!(size_of::<RegionWithPath>() == 1272);
    const _: () = assert!(std::mem::offset_of!(RegionWithPath, vnode) == 96);
    const _: () = assert!(std::mem::offset_of!(libc::vnode_info_path, vip_path) == 152);
    // SAFETY: dyld owns image zero's header for the lifetime of this process. We use only
    // its address, never dereference arbitrary process memory or an untrusted file pointer.
    let header = unsafe { _dyld_get_image_header(0) };
    if header.is_null() {
        return Err(failure(
            "startup_identity_unavailable",
            "The loaded executable image is unavailable",
        ));
    }
    let address = header as usize as u64;
    // SAFETY: dyld's main-image pointer above names a live Mach-O header, not file input.
    if unsafe { (*header).magic } != 0xfeed_facf {
        return Err(failure(
            "startup_identity_unavailable",
            "The loaded main image is not a supported 64-bit Mach-O executable",
        ));
    }
    let header_bytes = size_of::<MachHeader64>();
    let mut info = std::mem::MaybeUninit::<RegionWithPath>::zeroed();
    // SAFETY: the public kernel query writes at most the supplied live buffer size. Only
    // an exact successful structure result is initialized/read below; the query is self-only.
    let count = unsafe {
        libc::proc_pidinfo(
            std::process::id() as i32,
            8,
            address,
            info.as_mut_ptr().cast(),
            size_of::<RegionWithPath>() as i32,
        )
    };
    if count != size_of::<RegionWithPath>() as i32 {
        return Err(failure(
            "startup_identity_unavailable",
            "Cannot establish the loaded executable vnode identity",
        ));
    }
    // SAFETY: the successful exact-size proc_pidinfo result initialized this structure.
    let info = unsafe { info.assume_init() };
    if address < info.region.address
        || info.region.size < header_bytes as u64
        || address
            > info
                .region
                .address
                .saturating_add(info.region.size.saturating_sub(header_bytes as u64))
        || info.vnode.vip_vi.vi_stat.vst_ino == 0
    {
        return Err(failure(
            "startup_identity_unavailable",
            "The mapped executable region has no verified backing vnode",
        ));
    }
    Ok(StartupMappedImageEvidence {
        device: u64::from(info.vnode.vip_vi.vi_stat.vst_dev),
        inode: info.vnode.vip_vi.vi_stat.vst_ino,
        kernel_reply_bytes: count as usize,
        expected_struct_bytes: size_of::<RegionWithPath>(),
        region_info_bytes: size_of::<RegionInfo>(),
        vnode_info_bytes: size_of::<libc::vnode_info>(),
        vnode_info_path_bytes: size_of::<libc::vnode_info_path>(),
        vnode_stat_bytes: size_of::<libc::vinfo_stat>(),
        vnode_offset: std::mem::offset_of!(RegionWithPath, vnode),
        vnode_path_offset: std::mem::offset_of!(libc::vnode_info_path, vip_path),
        region_contains_header: true,
        loaded_header_bytes: header_bytes,
    })
}

fn pinned_executable() -> Result<&'static PinnedExecutable, EngineError> {
    static PINNED: OnceLock<Result<PinnedExecutable, (String, String)>> = OnceLock::new();
    PINNED.get_or_init(|| {
        let pin = || -> Result<PinnedExecutable, EngineError> {
            // Get mapped identity BEFORE resolving/opening any possibly replaced pathname.
            #[cfg(target_os = "macos")]
            let mapped = Some(mapped_executable_vnode()?);
            #[cfg(not(target_os = "macos"))]
            let mapped: Option<StartupMappedImageEvidence> = None;
            let path = std::env::current_exe().map_err(|_| failure("startup_identity_unavailable", "Cannot resolve the executable path"))?;
            let mut file = open_executable(&path)?;
            let identity = file_identity(&file)?;
            if mapped.as_ref().is_some_and(|mapped| (identity.device & u64::from(u32::MAX), identity.inode) != (mapped.device, mapped.inode)) {
                return Err(failure("startup_executable_replaced", "The executable pathname no longer identifies this process's loaded image; start the installed app again"));
            }
            let sha256 = hash_executable(&mut file)?;
            if file_identity(&file)? != identity { return Err(failure("startup_executable_replaced", "The executable changed while its loaded identity was being pinned")); }
            let recovery_helper=crate::recovery_attestation::capture(&path).map_err(|error|error.to_string());
            Ok(PinnedExecutable { path, _file: file, identity, sha256, mapped, recovery_helper })
        };
        pin().map_err(|error| (error.code().to_owned(), error.to_string()))
    }).as_ref().map_err(|(code, message)| failure(code, message))
}

/// This digest belongs to the descriptor verified against the actual loaded main image.
/// It is captured once before startup lock waiting and never hashes a replacement path.
pub(crate) fn loaded_executable_sha256() -> Result<&'static str, EngineError> {
    Ok(pinned_executable()?.sha256.as_str())
}
pub(crate) fn verified_recovery_helper()
-> Result<crate::recovery_snapshot::VerifiedRecoveryHelper, EngineError> {
    let identity = pinned_executable()?.recovery_helper.as_ref().map_err(|_| {
        failure(
            "session_recovery_untrusted",
            "The loaded app has no authenticated recovery helper manifest",
        )
    })?;
    crate::recovery_snapshot::prepare(identity)
}

fn bundle_install_lock(executable: &Path) -> Option<PathBuf> {
    let macos = executable.parent()?;
    let contents = macos.parent()?;
    let bundle = contents.parent()?;
    if macos.file_name()? != "MacOS"
        || contents.file_name()? != "Contents"
        || bundle.extension()? != "app"
    {
        return None;
    }
    Some(bundle.parent()?.join(".macos-computer-use-install.lock"))
}

/// Hold this shared guard until EngineSocketHost has either established socket ownership
/// or failed. Dropping it before socket admission reintroduces a stop-before-bind race.
pub struct EngineStartupAdmission {
    _lock: Option<File>,
}
impl EngineStartupAdmission {
    /// Passive diagnostics for a VM receipt; callers record this while socket ownership
    /// is established and this shared admission guard is still alive.
    pub fn evidence(&self) -> Result<StartupAdmissionEvidence, EngineError> {
        let pinned = pinned_executable()?;
        let install_lock = match (&self._lock, bundle_install_lock(&pinned.path)) {
            (Some(lock), Some(path)) => Some(validate_install_lock(lock, &path)?),
            _ => None,
        };
        Ok(StartupAdmissionEvidence {
            mapped: pinned.mapped.clone(),
            pinned: StartupPinnedImageEvidence {
                device: pinned.identity.device,
                inode: pinned.identity.inode,
                sha256: pinned.sha256.clone(),
            },
            install_lock,
        })
    }
}

/// Pin loaded executable identity, wait for the transaction lock, then refuse a stale
/// loaded process if the installer replaced its bundle while it waited. Raw development
/// executables still pin identity but have no per-bundle installation transaction.
pub fn acquire_engine_startup_admission(
    timeout: Duration,
) -> Result<EngineStartupAdmission, EngineError> {
    let pinned = pinned_executable()?;
    let Some(path) = bundle_install_lock(&pinned.path) else {
        return Ok(EngineStartupAdmission { _lock: None });
    };
    let lock = acquire_shared_install_lock(&path, timeout)?;
    let mut installed = open_executable(&pinned.path)?;
    if file_identity(&installed)? != pinned.identity
        || hash_executable(&mut installed)? != pinned.sha256
        || file_identity(&installed)? != pinned.identity
    {
        return Err(failure(
            "startup_executable_replaced",
            "The installed executable changed while this process waited for installation; start the installed app again",
        ));
    }
    Ok(EngineStartupAdmission { _lock: Some(lock) })
}

#[cfg(unix)]
fn acquire_shared_install_lock(path: &Path, timeout: Duration) -> Result<File, EngineError> {
    use std::os::fd::AsRawFd;
    use std::os::unix::fs::OpenOptionsExt;
    use std::time::Instant;
    let lock = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW)
        .open(path)
        .map_err(|_| {
            failure(
                "startup_install_lock_unavailable",
                "Cannot open the permanent install admission lock",
            )
        })?;
    validate_install_lock(&lock, path)?;
    let started = Instant::now();
    loop {
        // SAFETY: lock owns this live descriptor. A nonblocking shared flock never changes
        // another process's lock and closing our file releases only our own admission.
        if unsafe { libc::flock(lock.as_raw_fd(), libc::LOCK_SH | libc::LOCK_NB) } == 0 {
            break;
        }
        let error = std::io::Error::last_os_error();
        if !matches!(
            error.kind(),
            std::io::ErrorKind::WouldBlock | std::io::ErrorKind::Interrupted
        ) {
            return Err(failure(
                "startup_install_lock_unavailable",
                "Cannot acquire shared install admission",
            ));
        }
        if started.elapsed() >= timeout.min(Duration::from_secs(120)) {
            return Err(failure(
                "startup_install_in_progress",
                "An installation still owns startup admission; no engine work was started",
            ));
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    validate_install_lock(&lock, path)?;
    Ok(lock)
}

#[cfg(unix)]
fn validate_install_lock(
    lock: &File,
    path: &Path,
) -> Result<StartupInstallLockEvidence, EngineError> {
    use std::os::unix::fs::MetadataExt;
    let opened = lock.metadata().map_err(|_| {
        failure(
            "startup_install_lock_unavailable",
            "Cannot read install admission lock identity",
        )
    })?;
    let current = std::fs::symlink_metadata(path).map_err(|_| {
        failure(
            "startup_install_lock_unavailable",
            "Cannot read the install admission lock path",
        )
    })?;
    // SAFETY: geteuid has no pointers or side effects and returns this process's uid.
    if !opened.is_file()
        || opened.uid() != unsafe { libc::geteuid() }
        || opened.mode() & 0o7777 != 0o600
        || opened.nlink() != 1
        || !current.is_file()
        || (opened.dev(), opened.ino()) != (current.dev(), current.ino())
    {
        return Err(failure(
            "startup_install_lock_unsafe",
            "Install admission requires the same owned regular 0600 lock file with one link",
        ));
    }
    Ok(StartupInstallLockEvidence {
        path: path.to_owned(),
        device: opened.dev(),
        inode: opened.ino(),
        uid: opened.uid(),
        mode: opened.mode() & 0o7777,
        links: opened.nlink(),
        held_shared: true,
    })
}
