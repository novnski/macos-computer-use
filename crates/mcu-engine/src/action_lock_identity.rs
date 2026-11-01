//! Recovery receipts bind the actual loaded executable and the actual listening endpoint.
use crate::{EngineError, health};
use serde::{Deserialize, Serialize};
use std::{
    os::unix::fs::{FileTypeExt, MetadataExt},
    path::Path,
};

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct LoadedExecutable {
    address: u64,
    path: String,
    device: u64,
    inode: u64,
}
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct HealthEndpoint {
    pub(crate) path: String,
    device: u64,
    inode: u64,
    uid: u32,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct OwnerReceipt {
    pub(crate) pid: i32,
    start: u64,
    uid: u32,
    executable: LoadedExecutable,
    pub(crate) endpoint: HealthEndpoint,
    pub(crate) instance: String,
}
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum HealthProbe {
    Responsive,
    Silent,
    Uncertain,
}

impl HealthEndpoint {
    pub(crate) fn capture(path: &Path) -> Result<Self, EngineError> {
        let metadata = std::fs::symlink_metadata(path)
            .map_err(|error| EngineError::Transport(error.to_string()))?;
        if !path.is_absolute()
            || !metadata.file_type().is_socket()
            || metadata.uid() != unsafe { libc::getuid() }
            || metadata.mode() & 0o777 != 0o600
        {
            return Err(EngineError::Transport("unverified health endpoint".into()));
        }
        let path = path
            .canonicalize()
            .map_err(|error| EngineError::Transport(error.to_string()))?
            .to_string_lossy()
            .into_owned();
        Ok(Self {
            path,
            device: metadata.dev(),
            inode: metadata.ino(),
            uid: metadata.uid(),
        })
    }
    pub(crate) fn unchanged(&self) -> bool {
        Self::capture(Path::new(&self.path)).is_ok_and(|current| current == *self)
    }
}
#[cfg(target_os = "macos")]
unsafe extern "C" {
    fn mcu_loaded_executable(
        pid: i32,
        address: *mut u64,
        device: *mut u64,
        inode: *mut u64,
        path: *mut std::ffi::c_char,
        capacity: u32,
    ) -> i32;
}
impl LoadedExecutable {
    #[cfg(target_os = "macos")]
    fn read(pid: i32, mut address: u64) -> Option<Self> {
        let mut device = 0;
        let mut inode = 0;
        let mut path = [0_i8; 1024];
        // SAFETY: the fixed native helper reads a loaded-image vnode and fills bounded outputs.
        if unsafe {
            mcu_loaded_executable(
                pid,
                &raw mut address,
                &raw mut device,
                &raw mut inode,
                path.as_mut_ptr(),
                path.len() as u32,
            )
        } != 1
        {
            return None;
        }
        let path = unsafe { std::ffi::CStr::from_ptr(path.as_ptr()) }
            .to_str()
            .ok()?
            .to_string();
        Some(Self {
            address,
            path,
            device,
            inode,
        })
    }
    #[cfg(not(target_os = "macos"))]
    fn read(_pid: i32, _address: u64) -> Option<Self> {
        None
    }
    fn current() -> Option<Self> {
        Self::read(std::process::id() as i32, 0)
    }
    fn same_file(&self, other: &Self) -> bool {
        self.path == other.path && self.device == other.device && self.inode == other.inode
    }
}
impl OwnerReceipt {
    pub(crate) fn current(endpoint: HealthEndpoint, instance: String) -> Option<Self> {
        let pid = std::process::id() as i32;
        Some(Self {
            pid,
            start: health::process_start(pid)?,
            uid: unsafe { libc::getuid() },
            executable: LoadedExecutable::current()?,
            endpoint,
            instance,
        })
    }
    pub(crate) fn verified(&self) -> bool {
        if self.pid <= 0
            || self.pid == std::process::id() as i32
            || self.uid != unsafe { libc::getuid() }
            || health::process_start(self.pid) != Some(self.start)
            || !self.endpoint.unchanged()
        {
            return false;
        }
        let Some(uid) = process_uid(self.pid) else {
            return false;
        };
        if uid != self.uid {
            return false;
        }
        let Some(loaded) = LoadedExecutable::read(self.pid, self.executable.address) else {
            return false;
        };
        let Some(ours) = LoadedExecutable::current() else {
            return false;
        };
        loaded == self.executable && loaded.same_file(&ours)
    }
    pub(crate) fn uid(&self) -> u32 {
        self.uid
    }
    pub(crate) fn start(&self) -> u64 {
        self.start
    }
}
#[cfg(target_os = "macos")]
fn process_uid(pid: i32) -> Option<u32> {
    let mut info = std::mem::MaybeUninit::<libc::proc_bsdinfo>::zeroed();
    let size = std::mem::size_of::<libc::proc_bsdinfo>();
    if unsafe {
        libc::proc_pidinfo(
            pid,
            libc::PROC_PIDTBSDINFO,
            0,
            info.as_mut_ptr().cast(),
            size as i32,
        )
    } != size as i32
    {
        return None;
    }
    Some(unsafe { info.assume_init() }.pbi_uid)
}
#[cfg(not(target_os = "macos"))]
fn process_uid(_pid: i32) -> Option<u32> {
    None
}
