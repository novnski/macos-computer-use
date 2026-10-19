use std::{
    env,
    fs::{self, OpenOptions},
    os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt},
    path::{Path, PathBuf},
    time::Duration,
};

use thiserror::Error;

pub const MAX_MESSAGE_BYTES: usize = 32 * 1024 * 1024;
pub const MAX_SESSIONS: usize = 8;

#[derive(Debug, Error)]
pub enum ConfigError {
    #[error("gateway configuration failed: {0}")]
    Io(#[from] std::io::Error),
    #[error("gateway socket path is too long; use MACOS_COMPUTER_USE_GATEWAY_DIR")]
    SocketPathTooLong,
    #[error("gateway directory must be owned by the current user and mode 0700")]
    UnsafeDirectory,
    #[error("MACOS_COMPUTER_USE_GATEWAY_IDLE_MS must be an integer of at least 1000")]
    InvalidIdleTimeout,
    #[error("cannot locate dist/server.js; set MACOS_COMPUTER_USE_LEGACY_SERVER during migration")]
    MissingLegacyServer,
}

#[derive(Clone, Debug)]
pub struct Config {
    pub directory: PathBuf,
    pub socket_path: PathBuf,
    pub idle_timeout: Duration,
    pub node: PathBuf,
    pub legacy_server: PathBuf,
}

impl Config {
    pub fn load() -> Result<Self, ConfigError> {
        let current_exe = env::current_exe()?;
        let directory = env::var_os("MACOS_COMPUTER_USE_GATEWAY_DIR")
            .map(PathBuf::from)
            .unwrap_or_else(|| default_gateway_directory(&current_exe));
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
        let legacy_server = env::var_os("MACOS_COMPUTER_USE_LEGACY_SERVER")
            .map(PathBuf::from)
            .or_else(|| sibling_legacy_server(&current_exe))
            .or_else(|| {
                env::current_dir()
                    .ok()
                    .map(|root| root.join("dist/server.js"))
                    .filter(|path| path.is_file())
            })
            .ok_or(ConfigError::MissingLegacyServer)?;
        Ok(Self {
            directory,
            socket_path,
            idle_timeout: Duration::from_millis(idle_ms),
            node: env::var_os("MACOS_COMPUTER_USE_NODE_PATH")
                .map(PathBuf::from)
                .unwrap_or_else(|| PathBuf::from("node")),
            legacy_server,
        })
    }

    pub fn prepare_private_directory(&self) -> Result<(), ConfigError> {
        let existed = self.directory.exists();
        fs::create_dir_all(&self.directory)?;
        if !existed {
            fs::set_permissions(&self.directory, fs::Permissions::from_mode(0o700))?;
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

fn default_gateway_directory(current_exe: &Path) -> PathBuf {
    current_exe
        .parent()
        .and_then(Path::parent)
        .map(|root| root.join("build/gateway"))
        .unwrap_or_else(|| PathBuf::from("build/gateway"))
}

fn sibling_legacy_server(current_exe: &Path) -> Option<PathBuf> {
    let candidate = current_exe.parent()?.join("server.js");
    candidate.is_file().then_some(candidate)
}
