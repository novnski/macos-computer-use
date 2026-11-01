//! Native host entrypoint. Nothing uses an installed Node/Bun/Swift helper at runtime.

use std::{
    collections::{HashMap, HashSet},
    io::{self, Read as _},
    sync::{Arc, Mutex},
    time::Duration,
};

use futures::{SinkExt, StreamExt};
use mcu_telemetry::{Level, Telemetry};
use serde_json::{Value, json};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    sync::{Semaphore, mpsc},
    task::JoinSet,
};
use tokio_tungstenite::{accept_async_with_config, tungstenite::Message};
use tokio_util::sync::CancellationToken;

mod connection;
mod http;
mod policy;
mod resource;
mod routing;
use connection::serve;
use http::{PrefixedStream, authenticated};
use routing::{queue_reply, receive_client, route_native};

use crate::{
    BrowserEndpoint, BrowserRequest, IsolatedProfile, MAX_CLIENTS, MAX_PENDING_REQUESTS,
    client::{MAX_CONTENT_PACKET, MAX_ROUTED_PACKET, websocket_config},
    native,
    registry::RegistryGuard,
    valid_identity, validate_request_mode,
};

const MAX_HTTP_HEADER: usize = 16 * 1024;
const MAX_CLIENT_PACKET: usize = crate::MAX_METADATA_PARAMS + 4096;

struct Outgoing {
    text: String,
    _budget: tokio::sync::OwnedSemaphorePermit,
}

struct ClientSlot {
    outgoing: mpsc::Sender<Outgoing>,
    pending: HashSet<u64>,
    stopped: CancellationToken,
    content: bool,
    task_id: String,
    operator_session: String,
    authority_identity: String,
    resource_id: Option<uuid::Uuid>,
}

struct State {
    endpoint: BrowserEndpoint,
    clients: Mutex<HashMap<String, ClientSlot>>,
    native: mpsc::Sender<Value>,
    stopped: CancellationToken,
    telemetry: Telemetry,
    policy: Option<crate::policy::PolicyAuthority>,
    policy_changed: tokio::sync::Notify,
    response_budget: Arc<Semaphore>,
    resources: tokio::sync::Mutex<HashMap<uuid::Uuid, Arc<resource::HostLease>>>,
}

fn isolated_profile() -> io::Result<Option<IsolatedProfile>> {
    let profile = std::env::var("MACOS_COMPUTER_USE_ISOLATED_PROFILE").ok();
    let task_id = std::env::var("MACOS_COMPUTER_USE_ISOLATED_TASK").ok();
    match (profile, task_id) {
        (None, None) => Ok(None),
        (Some(profile), Some(task_id))
            if !profile.is_empty() && profile.len() <= 512 && valid_identity(&task_id) =>
        {
            Ok(Some(IsolatedProfile { profile, task_id }))
        }
        _ => Err(io::Error::other(
            "incomplete isolated profile owner identity",
        )),
    }
}

/// Runs until Chrome closes stdin, native output fails, or termination is requested. Startup must
/// receive a valid hello before a listener/registry can be exposed. Every restart gets a new token.
pub async fn run(telemetry: Telemetry) -> io::Result<()> {
    let mut input = native::stdin_transport()?;
    let hello = tokio::time::timeout(Duration::from_secs(15), native::read_packet(&mut input))
        .await
        .map_err(|_| io::Error::new(io::ErrorKind::TimedOut, "native hello timed out"))??
        .ok_or_else(|| io::Error::new(io::ErrorKind::UnexpectedEof, "native hello missing"))?;
    let instance = hello["instanceId"]
        .as_str()
        .filter(|id| valid_identity(id))
        .ok_or_else(|| io::Error::other("invalid native instance identity"))?;
    let protocol_version = hello["protocolVersion"].as_u64().unwrap_or(1);
    if hello["type"] != "hello" || !(1..=4).contains(&protocol_version) {
        return Err(io::Error::other("unsupported native hello/protocol"));
    }
    let isolated = isolated_profile()?;
    let listener = TcpListener::bind(("127.0.0.1", 0)).await?;
    let mut random = [0_u8; 32];
    std::fs::File::open("/dev/urandom")?.read_exact(&mut random)?;
    let token = random
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect::<String>();
    let authority = crate::policy::PolicyAuthority::configured();
    let policy_identity = authority.as_ref().and_then(|policy| policy.identity());
    let endpoint = BrowserEndpoint {
        pid: std::process::id(),
        browser_pid: unsafe { libc::getppid() } as u32,
        id: instance.into(),
        name: if isolated.is_some() {
            "Chrome for Testing (isolated)".into()
        } else {
            hello["name"]
                .as_str()
                .filter(|name| name.len() <= 256)
                .unwrap_or("Chrome")
                .into()
        },
        kind: "extension".into(),
        protocol_version: protocol_version as u32,
        cleanup_protocol_version: u32::try_from(
            hello["cleanupProtocolVersion"].as_u64().unwrap_or(0),
        )
        .unwrap_or(0),
        policy_ready: policy_identity.is_some()
            && protocol_version >= 4
            && hello["cleanupProtocolVersion"] == 1,
        policy_identity,
        port: listener.local_addr()?.port(),
        token,
        isolated,
    };
    let _registry = RegistryGuard::register(&endpoint)?;
    let stopped = CancellationToken::new();
    let (native_tx, mut native_rx) = mpsc::channel::<Value>(64);
    let state = Arc::new(State {
        endpoint,
        clients: Mutex::new(HashMap::new()),
        native: native_tx,
        stopped: stopped.clone(),
        telemetry: telemetry.clone(),
        policy: authority,
        policy_changed: tokio::sync::Notify::new(),
        response_budget: Arc::new(Semaphore::new(64 * 1024 * 1024)),
        resources: tokio::sync::Mutex::new(HashMap::new()),
    });
    let writer_stop = stopped.clone();
    let writer_state = state.clone();
    let mut output = native::stdout_transport()?;
    native::write_packet(
        &mut output,
        &json!({"type": "ready", "rustPolicy": state.endpoint.policy_ready}),
        protocol_version as u32,
    )
    .await?;
    let writer = tokio::spawn(async move {
        loop {
            let mut packet = tokio::select! {
                biased;
                _ = writer_stop.cancelled() => break,
                packet = native_rx.recv() => match packet { Some(packet) => packet, None => break },
            };
            // Closing a client discards commands/scopes that have not started writing. A frame
            // already in progress has an uncertain outcome and must finish or close native IO.
            if packet["type"] != "disconnect"
                && packet["type"] != "client_stop"
                && packet["type"] != "rust_policy"
                && packet["type"] != "task_end"
                && !packet["clientId"].as_str().is_some_and(|id| {
                    writer_state
                        .clients
                        .lock()
                        .expect("browser clients lock")
                        .get(id)
                        .is_some_and(|client| !client.stopped.is_cancelled())
                })
            {
                continue;
            }
            if !policy::authorize_packet(&writer_state, &mut packet).await {
                continue;
            }
            if !matches!(
                tokio::time::timeout(
                    Duration::from_secs(10),
                    native::write_packet(&mut output, &packet, protocol_version as u32)
                )
                .await,
                Ok(Ok(()))
            ) {
                writer_stop.cancel();
                break;
            }
        }
        // Best-effort explicit detach on a clean shutdown; one total drain budget.
        let _ = tokio::time::timeout(Duration::from_secs(1), async {
            while let Ok(packet) = native_rx.try_recv() {
                if packet["type"] == "disconnect" {
                    native::write_packet(&mut output, &packet, protocol_version as u32).await?;
                }
            }
            Ok::<_, io::Error>(())
        })
        .await;
    });
    // Frame reads must not be canceled and restarted by the accept/select loop: read_exact is
    // not cancellation-safe after it consumes a partial header/body.
    let (packet_tx, mut packet_rx) = mpsc::channel(1);
    let reader = tokio::spawn(async move {
        loop {
            let packet = native::read_packet(&mut input).await;
            let terminal = !matches!(&packet, Ok(Some(_)));
            if packet_tx.send(packet).await.is_err() || terminal {
                break;
            }
        }
    });
    let mut tasks = JoinSet::new();
    let policy_watch = tokio::spawn(policy::watch(state.clone()));
    let permits = Arc::new(Semaphore::new(MAX_CLIENTS + 8));
    let mut sigterm = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())?;
    let mut sigint = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::interrupt())?;
    telemetry
        .event(Level::Info, "browser_host_ready", None)
        .count("protocol_version", protocol_version)
        .emit();
    let result = loop {
        tokio::select! {
            biased;
            _ = stopped.cancelled() => break Err(io::Error::other("native output unavailable")),
            _ = sigterm.recv() => break Ok(()),
            _ = sigint.recv() => break Ok(()),
            packet = packet_rx.recv() => match packet {
                Some(Ok(Some(packet))) => {
                    if packet["type"] == "task_cleanup_done" || packet["type"] == "task_cleanup_failed" {
                        resource::receipt(&state, &packet).await;
                    } else {
                        route_native(&state, packet);
                    }
                },
                Some(Ok(None)) | None => break Ok(()),
                Some(Err(error)) => break Err(error),
            },
            connection = listener.accept() => {
                let (socket, _) = match connection { Ok(connection) => connection, Err(error) => break Err(error) };
                if let Ok(permit) = permits.clone().try_acquire_owned() {
                    let state = state.clone();
                    tasks.spawn(async move { let _permit = permit; serve(socket, state).await; });
                }
            }
            Some(_) = tasks.join_next() => {},
        }
    };
    // Chrome's own disconnect handler releases all clients if native stdio is gone. When stdout
    // remains writable, send explicit disconnects too; never wait without a hard cleanup budget.
    let ids: Vec<_> = state
        .clients
        .lock()
        .expect("browser clients lock")
        .keys()
        .cloned()
        .collect();
    for id in ids {
        if let Some(client) = state
            .clients
            .lock()
            .expect("browser clients lock")
            .remove(&id)
        {
            client.stopped.cancel();
        }
        let _ = state
            .native
            .try_send(json!({"type":"disconnect", "clientId":id}));
    }
    stopped.cancel();
    resource::cancel_watches(&state).await;
    policy_watch.abort();
    if tokio::time::timeout(Duration::from_secs(2), async {
        while tasks.join_next().await.is_some() {}
    })
    .await
    .is_err()
    {
        tasks.abort_all();
    }
    reader.abort();
    let _ = reader.await;
    let mut writer = writer;
    if tokio::time::timeout(Duration::from_secs(2), &mut writer)
        .await
        .is_err()
    {
        writer.abort();
    }
    telemetry
        .event(Level::Info, "browser_host_stopped", None)
        .flag("clean", result.is_ok())
        .emit();
    result
}

struct Handshake {
    task_id: String,
    tab_id: Option<i64>,
    content: bool,
    operator_session: String,
    authority_identity: String,
    resource: Option<mcu_engine::SessionResourceRecovery>,
}
