use std::{
    ffi::CString,
    fs::{self, DirBuilder, File, OpenOptions},
    io::{self, Read, Write},
    os::{
        fd::{AsRawFd, FromRawFd},
        unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt},
    },
    path::{Path, PathBuf},
    time::Duration,
};

use futures::{StreamExt, stream};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

use crate::{BrowserEndpoint, valid_identity};

pub fn registry_dir() -> PathBuf {
    std::env::var_os("MACOS_COMPUTER_USE_BROWSER_REGISTRY_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            PathBuf::from(std::env::var_os("HOME").unwrap_or_default())
                .join("Library/Caches/macos-computer-use/browsers")
        })
}

struct PrivateDirectory {
    directory: File,
    path: PathBuf,
}

impl PrivateDirectory {
    fn open(path: &Path, create: bool) -> io::Result<Self> {
        if !path.is_absolute() {
            return Err(io::Error::other("browser registry must be absolute"));
        }
        if create {
            DirBuilder::new().recursive(true).mode(0o700).create(path)?;
        }
        let directory = OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_DIRECTORY | libc::O_CLOEXEC)
            .open(path)?;
        let metadata = directory.metadata()?;
        if metadata.uid() != unsafe { libc::geteuid() } || metadata.mode() & 0o077 != 0 {
            return Err(io::Error::other("browser registry is not owner-private"));
        }
        Ok(Self {
            directory,
            path: path.to_path_buf(),
        })
    }

    fn file(&self, name: &str, create: bool) -> io::Result<File> {
        let name = CString::new(name).map_err(|_| io::Error::other("invalid registry filename"))?;
        // Check special-file metadata without waiting for a FIFO peer or device read. The
        // checked records are regular files, for which O_NONBLOCK does not change reads.
        let flags = libc::O_NOFOLLOW
            | libc::O_CLOEXEC
            | libc::O_NONBLOCK
            | if create {
                libc::O_WRONLY | libc::O_CREAT | libc::O_EXCL
            } else {
                libc::O_RDONLY
            };
        // openat pins the checked directory inode even if its path is renamed concurrently.
        let fd = unsafe { libc::openat(self.directory.as_raw_fd(), name.as_ptr(), flags, 0o600) };
        if fd < 0 {
            return Err(io::Error::last_os_error());
        }
        let file = unsafe { File::from_raw_fd(fd) };
        let metadata = file.metadata()?;
        if !metadata.is_file()
            || metadata.uid() != unsafe { libc::geteuid() }
            || metadata.mode() & 0o077 != 0
            || metadata.nlink() != 1
            || metadata.len() > 4096
        {
            return Err(io::Error::other(
                "browser registry record is not owner-private",
            ));
        }
        Ok(file)
    }

    fn read(&self, name: &str) -> io::Result<BrowserEndpoint> {
        let mut bytes = Vec::new();
        self.file(name, false)?.take(4097).read_to_end(&mut bytes)?;
        if bytes.len() > 4096 {
            return Err(io::Error::other("oversized browser record"));
        }
        serde_json::from_slice(&bytes).map_err(|_| io::Error::other("invalid browser record"))
    }
}

pub(crate) struct RegistryGuard {
    directory: PrivateDirectory,
    name: String,
    token: String,
}

impl RegistryGuard {
    pub(crate) fn register(endpoint: &BrowserEndpoint) -> io::Result<Self> {
        let directory = PrivateDirectory::open(&registry_dir(), true)?;
        let name = format!("{}.json", endpoint.pid);
        let bytes = serde_json::to_vec(endpoint)
            .map_err(|_| io::Error::other("registry encoding failed"))?;
        if bytes.len() > 4096 {
            return Err(io::Error::other("browser identity too large"));
        }
        // This process owns endpoint.pid. A same-PID record from before our start is stale by
        // definition; replace only a checked same-user private record, never an unsafe path.
        if let Ok(previous) = directory.read(&name)
            && previous.pid == endpoint.pid
        {
            let file = CString::new(name.as_str()).expect("numeric registry name");
            unsafe {
                libc::unlinkat(directory.directory.as_raw_fd(), file.as_ptr(), 0);
            }
        }
        let mut file = directory.file(&name, true)?;
        file.write_all(&bytes)?;
        file.sync_all()?;
        Ok(Self {
            directory,
            name,
            token: endpoint.token.clone(),
        })
    }
}

impl Drop for RegistryGuard {
    fn drop(&mut self) {
        if self
            .directory
            .read(&self.name)
            .is_ok_and(|record| record.token == self.token)
        {
            let name = CString::new(self.name.as_str()).expect("numeric registry name");
            unsafe {
                libc::unlinkat(self.directory.directory.as_raw_fd(), name.as_ptr(), 0);
            }
        }
    }
}

pub(crate) fn valid_endpoint(endpoint: &BrowserEndpoint, task: &str) -> bool {
    endpoint.pid > 0
        && endpoint.browser_pid > 0
        && endpoint.port > 0
        && valid_identity(&endpoint.id)
        && endpoint.name.len() <= 256
        && endpoint.token.len() == 64
        && endpoint.token.bytes().all(|byte| byte.is_ascii_hexdigit())
        && endpoint.kind == "extension"
        && (1..=4).contains(&endpoint.protocol_version)
        && endpoint.isolated.as_ref().is_none_or(|isolated| {
            isolated.task_id == task
                && valid_identity(&isolated.task_id)
                && !isolated.profile.is_empty()
                && isolated.profile.len() <= 512
        })
}

pub(crate) async fn probe_status(endpoint: &BrowserEndpoint) -> bool {
    let probe = async {
        let mut socket = tokio::net::TcpStream::connect(("127.0.0.1", endpoint.port)).await?;
        let request = format!(
            "GET /status HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer {}\r\nConnection: close\r\n\r\n",
            endpoint.token
        );
        socket.write_all(request.as_bytes()).await?;
        let mut bytes = Vec::new();
        (&mut socket).take(4097).read_to_end(&mut bytes).await?;
        if bytes.len() > 4096 {
            return Ok(false);
        }
        let Some(split) = bytes.windows(4).position(|part| part == b"\r\n\r\n") else {
            return Ok(false);
        };
        let Ok(status) = serde_json::from_slice::<serde_json::Value>(&bytes[split + 4..]) else {
            return Ok(false);
        };
        Ok::<_, io::Error>(
            bytes.starts_with(b"HTTP/1.1 200 ")
                && status["connected"] == true
                && status["pid"] == endpoint.pid
                && status["instanceId"] == endpoint.id,
        )
    };
    tokio::time::timeout(Duration::from_secs(1), probe)
        .await
        .ok()
        .and_then(Result::ok)
        .unwrap_or(false)
}

/// Stale crash records, unsafe files and foreign isolated profiles are ignored. Discovery never
/// reconnects a previously dispatched request or mutates another host's registry entry.
pub async fn discover(task_id: &str) -> Vec<BrowserEndpoint> {
    discover_in(&registry_dir(), task_id).await
}

pub(crate) async fn discover_in(path: &Path, task_id: &str) -> Vec<BrowserEndpoint> {
    if !valid_identity(task_id) {
        return vec![];
    }
    let Ok(directory) = PrivateDirectory::open(path, false) else {
        return vec![];
    };
    let Ok(entries) = fs::read_dir(&directory.path) else {
        return vec![];
    };
    let candidates: Vec<_> = entries
        .flatten()
        .take(256)
        .filter_map(|entry| {
            let name = entry.file_name();
            let name = name.to_str()?;
            let pid = name.strip_suffix(".json")?.parse::<u32>().ok()?;
            if name != format!("{pid}.json") {
                return None;
            }
            let endpoint = directory.read(name).ok()?;
            if endpoint.pid != pid || !valid_endpoint(&endpoint, task_id) {
                return None;
            }
            let pid = i32::try_from(pid).ok()?;
            (unsafe { libc::kill(pid, 0) } == 0).then_some(endpoint)
        })
        .collect();
    stream::iter(candidates)
        .map(|endpoint| async move { probe_status(&endpoint).await.then_some(endpoint) })
        .buffer_unordered(8)
        .filter_map(|endpoint| async { endpoint })
        .collect()
        .await
}
