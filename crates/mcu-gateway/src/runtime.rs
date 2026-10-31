use std::{
    collections::hash_map::DefaultHasher,
    env,
    hash::{Hash, Hasher},
    os::unix::fs::MetadataExt,
    path::{Path, PathBuf},
};

use crate::config::ConfigError;

#[derive(Clone, Debug)]
pub enum SessionRuntime {
    Legacy {
        node: PathBuf,
        server: PathBuf,
    },
    Rust {
        server: PathBuf,
        engine_socket: PathBuf,
    },
}

fn server_path(executable: &Path, variable: &str, basename: &str) -> Option<PathBuf> {
    if let Some(path) = env::var_os(variable) {
        return Some(PathBuf::from(path));
    }
    executable
        .parent()
        .map(|parent| parent.join(basename))
        .filter(|path| path.is_file())
        .or_else(|| {
            env::current_dir()
                .ok()
                .map(|root| root.join("dist").join(basename))
                .filter(|path| path.is_file())
        })
}

impl SessionRuntime {
    pub fn load(executable: &Path) -> Result<Self, ConfigError> {
        let requested = match env::var("MACOS_COMPUTER_USE_GATEWAY_RUNTIME") {
            Ok(value) => value,
            Err(env::VarError::NotPresent) => "legacy".to_owned(),
            Err(_) => return Err(ConfigError::InvalidRuntime),
        };
        match requested.as_str() {
            "legacy" => Ok(Self::Legacy {
                node: env::var_os("MACOS_COMPUTER_USE_NODE_PATH")
                    .map(PathBuf::from)
                    .unwrap_or_else(|| PathBuf::from("node")),
                server: server_path(executable, "MACOS_COMPUTER_USE_LEGACY_SERVER", "server.js")
                    .ok_or(ConfigError::MissingLegacyServer)?
                    .canonicalize()?,
            }),
            "rust" => {
                let server =
                    server_path(executable, "MACOS_COMPUTER_USE_RUST_SERVER", "mcu-server")
                        .filter(|path| path.is_file())
                        .ok_or(ConfigError::MissingRustServer)?
                        .canonicalize()?;
                let engine_socket = env::var_os("MACOS_COMPUTER_USE_ENGINE_SOCKET")
                    .map(PathBuf::from)
                    .filter(|path| path.is_absolute())
                    .ok_or(ConfigError::MissingEngineSocket)?;
                Ok(Self::Rust {
                    server,
                    engine_socket,
                })
            }
            _ => Err(ConfigError::InvalidRuntime),
        }
    }

    pub fn name(&self) -> &'static str {
        match self {
            Self::Legacy { .. } => "legacy",
            Self::Rust { .. } => "rust",
        }
    }

    pub fn identity(&self) -> Result<String, ConfigError> {
        let mut hash = DefaultHasher::new();
        "mcu-gateway-runtime-v1".hash(&mut hash);
        self.name().hash(&mut hash);
        let server = match self {
            Self::Legacy { node, server } => {
                node.hash(&mut hash);
                server
            }
            Self::Rust {
                server,
                engine_socket,
            } => {
                engine_socket.hash(&mut hash);
                server
            }
        };
        for path in [server.clone(), env::current_exe()?] {
            let metadata = path.metadata()?;
            if !metadata.is_file() {
                return Err(ConfigError::InvalidRuntime);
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
        Ok(format!("{}-{:016x}", self.name(), hash.finish()))
    }

    pub fn command(&self, session_id: &str) -> tokio::process::Command {
        let mut command = match self {
            Self::Legacy { node, server } => {
                let mut command = tokio::process::Command::new(node);
                command.arg(server);
                command
            }
            Self::Rust {
                server,
                engine_socket,
            } => {
                let mut command = tokio::process::Command::new(server);
                command
                    .env("MACOS_COMPUTER_USE_MIGRATION_PROBE", "0")
                    .env("MACOS_COMPUTER_USE_RUST_CONNECTED_SERVER", "1")
                    .env("MACOS_COMPUTER_USE_ENGINE_SOCKET", engine_socket)
                    .env("MACOS_COMPUTER_USE_ENGINE_SESSION_ID", session_id);
                command
            }
        };
        command.env("MACOS_COMPUTER_USE_TASK_ID", session_id);
        command
    }

    pub fn configure_daemon(&self, command: &mut std::process::Command) {
        command.env("MACOS_COMPUTER_USE_GATEWAY_RUNTIME", self.name());
        match self {
            Self::Legacy { node, server } => {
                command
                    .env("MACOS_COMPUTER_USE_NODE_PATH", node)
                    .env("MACOS_COMPUTER_USE_LEGACY_SERVER", server);
            }
            Self::Rust {
                server,
                engine_socket,
            } => {
                command
                    .env("MACOS_COMPUTER_USE_RUST_SERVER", server)
                    .env("MACOS_COMPUTER_USE_ENGINE_SOCKET", engine_socket);
            }
        }
    }
}
