use std::{
    collections::hash_map::DefaultHasher,
    env,
    hash::{Hash, Hasher},
    os::unix::fs::MetadataExt,
    path::{Path, PathBuf},
};

use crate::config::ConfigError;

#[derive(Clone, Debug)]
pub struct SessionRuntime {
    server: PathBuf,
    engine_socket: PathBuf,
}

impl SessionRuntime {
    pub const NAME: &'static str = "rust";

    pub fn load(executable: &Path) -> Result<Self, ConfigError> {
        if env::var_os("MACOS_COMPUTER_USE_GATEWAY_RUNTIME")
            .is_some_and(|value| value != Self::NAME)
        {
            return Err(ConfigError::InvalidRuntime);
        }
        let server = executable
            .with_file_name("mcu-server")
            .canonicalize()
            .map_err(|_| ConfigError::MissingRustServer)?;
        if !server.is_file() {
            return Err(ConfigError::MissingRustServer);
        }
        if let Some(requested) = env::var_os("MACOS_COMPUTER_USE_RUST_SERVER")
            && Path::new(&requested).canonicalize()? != server
        {
            return Err(ConfigError::InvalidServer);
        }
        let engine_socket = env::var_os("MACOS_COMPUTER_USE_ENGINE_SOCKET")
            .map(PathBuf::from)
            .filter(|path| path.is_absolute())
            .ok_or(ConfigError::MissingEngineSocket)?;
        Ok(Self {
            server,
            engine_socket,
        })
    }

    pub fn identity(&self) -> Result<String, ConfigError> {
        let mut hash = DefaultHasher::new();
        "mcu-gateway-runtime-v1".hash(&mut hash);
        Self::NAME.hash(&mut hash);
        self.engine_socket.hash(&mut hash);
        for path in [&self.server, &env::current_exe()?] {
            let metadata = path.metadata()?;
            if !metadata.is_file() {
                return Err(ConfigError::InvalidServer);
            }
            path.hash(&mut hash);
            (
                metadata.dev(),
                metadata.ino(),
                metadata.len(),
                metadata.mtime(),
                metadata.mtime_nsec(),
            )
                .hash(&mut hash);
        }
        Ok(format!("{}-{:016x}", Self::NAME, hash.finish()))
    }

    pub fn command(&self, session_id: &str) -> tokio::process::Command {
        let mut command = tokio::process::Command::new(&self.server);
        command
            .env("MACOS_COMPUTER_USE_MIGRATION_PROBE", "0")
            .env("MACOS_COMPUTER_USE_RUST_CONNECTED_SERVER", "1")
            .env("MACOS_COMPUTER_USE_ENGINE_SOCKET", &self.engine_socket)
            .env("MACOS_COMPUTER_USE_ENGINE_SESSION_ID", session_id)
            .env("MACOS_COMPUTER_USE_TASK_ID", session_id);
        command
    }

    pub fn configure_daemon(&self, command: &mut std::process::Command) {
        command
            .env("MACOS_COMPUTER_USE_GATEWAY_RUNTIME", Self::NAME)
            .env("MACOS_COMPUTER_USE_RUST_SERVER", &self.server)
            .env("MACOS_COMPUTER_USE_ENGINE_SOCKET", &self.engine_socket);
    }
}
