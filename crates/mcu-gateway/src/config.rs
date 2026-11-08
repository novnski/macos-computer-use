use std::{
    env,
    fs::{self, OpenOptions},
    os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt, PermissionsExt},
    path::PathBuf,
    time::Duration,
};

use crate::runtime::SessionRuntime;
use thiserror::Error;

pub const MAX_MESSAGE_BYTES: usize = 32 * 1024 * 1024;
pub const MAX_SESSIONS: usize = 8;

#[derive(Debug, Error)]
pub enum ConfigError {
    #[error("gateway configuration failed: {0}")]
    Io(#[from] std::io::Error),
    #[error("gateway socket path is too long; use MACOS_COMPUTER_USE_GATEWAY_DIR")]
    SocketPathTooLong,
    #[error("HOME must be an absolute user home or set MACOS_COMPUTER_USE_GATEWAY_DIR")]
    MissingHome,
    #[error("gateway directory must be owned by the current user and mode 0700")]
    UnsafeDirectory,
    #[error("MACOS_COMPUTER_USE_GATEWAY_IDLE_MS must be an integer of at least 1000")]
    InvalidIdleTimeout,
    #[error("cannot locate dist/server.js; set MACOS_COMPUTER_USE_LEGACY_SERVER during migration")]
    MissingLegacyServer,
    #[error("Rust gateway backend requires a built mcu-server; no legacy fallback is allowed")]
    MissingRustServer,
    #[error(
        "Rust gateway backend requires an absolute MACOS_COMPUTER_USE_ENGINE_SOCKET for the running app-owned engine"
    )]
    MissingEngineSocket,
    #[error(
        "MACOS_COMPUTER_USE_GATEWAY_RUNTIME must be legacy or rust with a regular session executable"
    )]
    InvalidRuntime,
}

#[derive(Clone, Debug)]
pub struct Config {
    pub directory: PathBuf,
    pub socket_path: PathBuf,
    pub idle_timeout: Duration,
    pub runtime: SessionRuntime,
    pub runtime_identity: String,
}

impl Config {
    pub fn load() -> Result<Self, ConfigError> {
        let current_exe = env::current_exe()?;
        let runtime = SessionRuntime::load(&current_exe)?;
        let runtime_identity = runtime.identity()?;
        let directory = match env::var_os("MACOS_COMPUTER_USE_GATEWAY_DIR") {
            Some(directory) => PathBuf::from(directory),
            None => {
                let default = default_gateway_directory()?;
                if runtime.name() == "rust" {
                    default.with_file_name("gateway-rust")
                } else {
                    default
                }
            }
        };
        let socket_path = directory.join("ipc.sock");
        if socket_path.as_os_str().as_encoded_bytes().len() > 100 {
            return Err(ConfigError::SocketPathTooLong);
        }
        let idle_ms = env::var("MACOS_COMPUTER_USE_GATEWAY_IDLE_MS")
            .ok()
            .map_or(Ok(8 * 60 * 60 * 1000_u64), |value| value.parse::<u64>())
            .map_err(|_| ConfigError::InvalidIdleTimeout)?;
        if idle_ms < 1000 {
            return Err(ConfigError::InvalidIdleTimeout);
        }
        Ok(Self {
            directory,
            socket_path,
            idle_timeout: Duration::from_millis(idle_ms),
            runtime,
            runtime_identity,
        })
    }

    pub fn prepare_private_directory(&self) -> Result<(), ConfigError> {
        if let Some(parent) = self.directory.parent() {
            fs::create_dir_all(parent)?;
        }
        // One mkdir with the final mode. Creating with the umask mode and narrowing it afterwards
        // let a concurrently starting proxy see the wider mode and refuse the directory as unsafe.
        match fs::DirBuilder::new().mode(0o700).create(&self.directory) {
            // A restrictive umask may also clear owner bits; this only ever narrows to 0700.
            Ok(()) => fs::set_permissions(&self.directory, fs::Permissions::from_mode(0o700))?,
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {}
            Err(error) => return Err(error.into()),
        }
        let metadata = self.directory.metadata()?;
        // SAFETY: `geteuid` reads process metadata and takes no pointers.
        let effective_user = unsafe { libc::geteuid() };
        if !metadata.is_dir() || metadata.uid() != effective_user || metadata.mode() & 0o077 != 0 {
            return Err(ConfigError::UnsafeDirectory);
        }
        Ok(())
    }

    pub fn open_private_append(&self, name: &str) -> Result<std::fs::File, ConfigError> {
        let path = self.directory.join(name);
        let file = OpenOptions::new()
            .create(true)
            .append(true)
            .mode(0o600)
            .open(path)?;
        file.set_permissions(fs::Permissions::from_mode(0o600))?;
        Ok(file)
    }
}

fn default_gateway_directory() -> Result<PathBuf, ConfigError> {
    let home = env::var_os("HOME")
        .map(PathBuf::from)
        .filter(|path| path.is_absolute())
        .ok_or(ConfigError::MissingHome)?;
    Ok(home.join("Library/Caches/macos-computer-use/gateway"))
}
