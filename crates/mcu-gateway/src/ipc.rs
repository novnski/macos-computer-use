use std::{
    fs::OpenOptions,
    os::unix::fs::{FileTypeExt, MetadataExt, OpenOptionsExt},
    process::Stdio,
    time::Duration,
};

use futures::{SinkExt, StreamExt};
use mcu_protocol::TraceContext;
use rmcp::{
    RoleServer,
    model::{ElicitRequestParams, ElicitResult, ElicitationAction, ProgressNotificationParam},
    service::RequestContext,
};
use tokio::net::UnixStream;
use tokio_util::codec::{Framed, LinesCodec};

use crate::{
    config::{Config, MAX_MESSAGE_BYTES},
    error::GatewayError,
    wire::{DaemonMessage, ElicitAnswer, Packet, RuntimePacket},
};

pub async fn rpc(
    config: &Config,
    packet: &Packet,
    idle_timeout: Duration,
    context: Option<&RequestContext<RoleServer>>,
) -> Result<serde_json::Value, GatewayError> {
    let stream = UnixStream::connect(&config.socket_path).await?;
    let mut framed = Framed::new(stream, LinesCodec::new_with_max_length(MAX_MESSAGE_BYTES));
    framed
        .send(serde_json::to_string(&RuntimePacket {
            runtime_identity: Some(config.runtime_identity.clone()),
            packet: packet.clone(),
        })?)
        .await
        .map_err(|error| GatewayError::Frame(error.to_string()))?;

    loop {
        let next = async {
            framed
                .next()
                .await
                .ok_or(GatewayError::Disconnected)?
                .map_err(|error| GatewayError::Frame(error.to_string()))
        };
        let line = if let Some(context) = context {
            tokio::select! {
                _ = context.ct.cancelled() => return Err(GatewayError::Cancelled),
                result = tokio::time::timeout(idle_timeout, next) => {
                    result.map_err(|_| GatewayError::Timeout(idle_timeout))??
                }
            }
        } else {
            tokio::time::timeout(idle_timeout, next)
                .await
                .map_err(|_| GatewayError::Timeout(idle_timeout))??
        };
        match serde_json::from_str::<DaemonMessage>(&line)? {
            DaemonMessage::Progress {
                progress,
                total,
                message,
            } => {
                if let Some(context) = context
                    && let Some(token) = context.meta.get_progress_token()
                {
                    let mut params = ProgressNotificationParam::new(token, progress);
                    if let Some(total) = total {
                        params = params.with_total(total);
                    }
                    if let Some(message) = message {
                        params = params.with_message(message);
                    }
                    let _ = context.peer.notify_progress(params).await;
                }
            }
            DaemonMessage::Elicit { id, params } => {
                let result = relay_elicitation(context, params).await;
                framed
                    .send(serde_json::to_string(&ElicitAnswer {
                        id,
                        result: serde_json::to_value(result)?,
                    })?)
                    .await
                    .map_err(|error| GatewayError::Frame(error.to_string()))?;
            }
            DaemonMessage::Reply {
                ok: true,
                data: Some(data),
                ..
            } => return Ok(data),
            DaemonMessage::Reply {
                ok: false,
                error: Some(error),
                ..
            } => return Err(GatewayError::Daemon(error)),
            DaemonMessage::Reply { .. } => return Err(GatewayError::InvalidReply),
        }
    }
}

async fn relay_elicitation(
    context: Option<&RequestContext<RoleServer>>,
    params: serde_json::Value,
) -> ElicitResult {
    let declined = || ElicitResult::new(ElicitationAction::Cancel);
    let Some(context) = context else {
        return declined();
    };
    if context
        .client_capabilities()
        .and_then(|capabilities| capabilities.elicitation)
        .is_none()
    {
        return declined();
    }
    let Ok(params) = serde_json::from_value::<ElicitRequestParams>(params) else {
        return declined();
    };
    context
        .peer
        .create_elicitation_with_timeout(params, Some(Duration::from_secs(10 * 60)))
        .await
        .unwrap_or_else(|_| declined())
}

pub async fn ensure_daemon(config: &Config) -> Result<(), GatewayError> {
    config.prepare_private_directory()?;
    match status_probe(config).await {
        Ok(_) => return Ok(()),
        Err(error) if error.connection_absent() => {}
        Err(error) => return Err(error),
    }

    let lock_path = config.directory.join("startup.lock");
    let lock = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&lock_path);
    match lock {
        Ok(mut lock_file) => {
            use std::io::Write as _;
            let _ = write!(lock_file, "{}", std::process::id());
            let _guard = StartupLock { path: lock_path };
            match status_probe(config).await {
                Ok(_) => return Ok(()),
                Err(error) if error.connection_absent() => {}
                Err(error) => return Err(error),
            }
            remove_safe_stale_socket(config)?;
            spawn_daemon(config)?;
            wait_for_daemon(config).await
        }
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
            wait_for_daemon(config).await
        }
        Err(error) => Err(error.into()),
    }
}

async fn status_probe(config: &Config) -> Result<serde_json::Value, GatewayError> {
    let status = rpc(
        config,
        &Packet::Status {
            trace: TraceContext::root().with_benchmark_env(),
        },
        Duration::from_millis(1500),
        None,
    )
    .await?;
    if status
        .get("sessionRuntime")
        .and_then(serde_json::Value::as_str)
        != Some(crate::runtime::SessionRuntime::NAME)
        || status
            .get("runtimeIdentity")
            .and_then(serde_json::Value::as_str)
            != Some(config.runtime_identity.as_str())
    {
        return Err(GatewayError::RuntimeMismatch);
    }
    Ok(status)
}

async fn wait_for_daemon(config: &Config) -> Result<(), GatewayError> {
    for _ in 0..100 {
        match status_probe(config).await {
            Ok(_) => return Ok(()),
            Err(error) if error.connection_absent() => {
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
            Err(error) => return Err(error),
        }
    }
    Err(GatewayError::Daemon(
        "gateway did not start; inspect daemon.log and startup.lock; no action was replayed"
            .to_string(),
    ))
}

fn remove_safe_stale_socket(config: &Config) -> Result<(), GatewayError> {
    let metadata = match std::fs::symlink_metadata(&config.socket_path) {
        Ok(value) => value,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error.into()),
    };
    // SAFETY: `geteuid` reads process metadata and takes no pointers.
    let effective_user = unsafe { libc::geteuid() };
    if !metadata.file_type().is_socket() || metadata.uid() != effective_user {
        return Err(GatewayError::Daemon(
            "unsafe gateway socket path".to_string(),
        ));
    }
    std::fs::remove_file(&config.socket_path)?;
    Ok(())
}

fn spawn_daemon(config: &Config) -> Result<(), GatewayError> {
    let executable = std::env::current_exe()?;
    let log = config.open_private_append("daemon.log")?;
    let stderr = log.try_clone()?;
    let mut command = std::process::Command::new(executable);
    config.runtime.configure_daemon(&mut command);
    command
        .arg("--daemon")
        .env("MACOS_COMPUTER_USE_GATEWAY_DIR", &config.directory)
        .stdin(Stdio::null())
        .stdout(Stdio::from(log))
        .stderr(Stdio::from(stderr))
        .spawn()?;
    Ok(())
}

struct StartupLock {
    path: std::path::PathBuf,
}

impl Drop for StartupLock {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.path);
    }
}
