use std::{
    collections::HashMap,
    os::unix::fs::PermissionsExt,
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering},
    },
    time::{Duration, Instant},
};

use futures::{SinkExt, StreamExt};
use mcu_protocol::{Outcome, TraceContext};
use mcu_telemetry::{Level, SafeLabel, Telemetry};
use rmcp::{
    ClientHandler, RoleClient, ServiceExt,
    model::{
        CallToolRequest, CallToolRequestParams, CancelledNotificationParam, ClientCapabilities,
        ClientConfig, ClientRequest, ElicitRequestParams, ElicitResult, ElicitationAction,
        Implementation, ProgressNotificationParam, ServerResult, Tool,
    },
    service::{NotificationContext, Peer, PeerRequestOptions, RequestContext, RunningService},
};
use serde_json::Value;
use tokio::{
    net::{UnixListener, UnixStream},
    sync::{Mutex, OwnedSemaphorePermit, RwLock, Semaphore, mpsc, oneshot},
};
use tokio_util::{
    codec::{Framed, LinesCodec},
    sync::CancellationToken,
};
use uuid::Uuid;

use crate::{
    config::{Config, MAX_MESSAGE_BYTES, MAX_SESSIONS},
    error::GatewayError,
    wire::{DaemonMessage, ElicitAnswer, GatewayStatus, OpenedSession, Packet},
};

type InnerService = RunningService<RoleClient, BridgeClient>;

#[derive(Clone)]
struct CallChannel {
    outgoing: mpsc::UnboundedSender<DaemonMessage>,
    answers: Arc<Mutex<HashMap<u64, oneshot::Sender<ElicitResult>>>>,
    next_elicitation: Arc<AtomicU64>,
    cancelled: CancellationToken,
}

impl CallChannel {
    fn progress(&self, params: ProgressNotificationParam) {
        let _ = self.outgoing.send(DaemonMessage::Progress {
            progress: params.progress,
            total: params.total,
            message: params.message,
        });
    }

    async fn elicit(&self, params: ElicitRequestParams) -> ElicitResult {
        if self.cancelled.is_cancelled() {
            return declined_elicitation();
        }
        let id = self.next_elicitation.fetch_add(1, Ordering::Relaxed) + 1;
        let (sender, receiver) = oneshot::channel();
        self.answers.lock().await.insert(id, sender);
        let params = match serde_json::to_value(params) {
            Ok(value) => value,
            Err(_) => return declined_elicitation(),
        };
        if self
            .outgoing
            .send(DaemonMessage::Elicit { id, params })
            .is_err()
        {
            self.answers.lock().await.remove(&id);
            return declined_elicitation();
        }
        tokio::select! {
            _ = self.cancelled.cancelled() => declined_elicitation(),
            result = tokio::time::timeout(Duration::from_secs(10 * 60), receiver) => {
                result.ok().and_then(Result::ok).unwrap_or_else(declined_elicitation)
            }
        }
    }
}

fn declined_elicitation() -> ElicitResult {
    ElicitResult::new(ElicitationAction::Cancel)
}

#[derive(Clone)]
struct BridgeClient {
    name: String,
    current: Arc<RwLock<Option<CallChannel>>>,
}

impl ClientHandler for BridgeClient {
    fn get_info(&self) -> ClientConfig {
        ClientConfig::new(
            ClientCapabilities::builder().enable_elicitation().build(),
            Implementation::new(self.name.clone(), "1"),
        )
    }

    async fn create_elicitation(
        &self,
        request: ElicitRequestParams,
        _context: RequestContext<RoleClient>,
    ) -> Result<ElicitResult, rmcp::ErrorData> {
        let channel = self.current.read().await.clone();
        Ok(match channel {
            Some(channel) => channel.elicit(request).await,
            None => declined_elicitation(),
        })
    }

    async fn on_progress(
        &self,
        params: ProgressNotificationParam,
        _context: NotificationContext<RoleClient>,
    ) {
        if let Some(channel) = self.current.read().await.clone() {
            channel.progress(params);
        }
    }
}

struct Session {
    peer: Peer<RoleClient>,
    service: Mutex<Option<InnerService>>,
    child: Mutex<Option<tokio::process::Child>>,
    queue: Mutex<()>,
    current: Arc<RwLock<Option<CallChannel>>>,
    active: AtomicUsize,
    last_used: AtomicU64,
    _slot: OwnedSemaphorePermit,
}

impl Session {
    async fn close(&self) {
        *self.current.write().await = None;
        if let Some(mut service) = self.service.lock().await.take() {
            let _ = service.close_with_timeout(Duration::from_secs(3)).await;
        }
        if let Some(mut child) = self.child.lock().await.take()
            && tokio::time::timeout(Duration::from_secs(2), child.wait())
                .await
                .is_err()
        {
            let _ = child.kill().await;
            let _ = child.wait().await;
        }
    }

    fn dead(&self) -> bool {
        self.peer.is_transport_closed()
    }
}

struct ActiveCall<'a> {
    session: &'a Session,
}

impl Drop for ActiveCall<'_> {
    fn drop(&mut self) {
        self.session.active.fetch_sub(1, Ordering::Relaxed);
    }
}

struct DaemonState {
    config: Config,
    catalog: Arc<Vec<Tool>>,
    sessions: RwLock<HashMap<String, Arc<Session>>>,
    slots: Arc<Semaphore>,
    stopping: AtomicBool,
    shutdown: CancellationToken,
    started: Instant,
    telemetry: Telemetry,
}

impl DaemonState {
    fn tick(&self) -> u64 {
        self.started.elapsed().as_millis().min(u128::from(u64::MAX)) as u64
    }

    async fn dispatch(
        self: &Arc<Self>,
        packet: Packet,
        channel: CallChannel,
    ) -> Result<Value, String> {
        if self.stopping.load(Ordering::Acquire) {
            return Err("Gateway is stopping; no action dispatched".to_string());
        }
        let trace = packet_trace(&packet).child();
        let operation = packet_operation(&packet);
        let span_label =
            SafeLabel::new(operation).unwrap_or_else(|| SafeLabel::from_static("unknown"));
        let span = self.telemetry.span(span_label, trace);
        let result = self.dispatch_inner(packet, channel).await;
        match &result {
            Ok(_) => span.finish(Outcome::Success, None),
            Err(error) => span.finish(Outcome::Error, SafeLabel::new(classify_error(error))),
        }
        result
    }

    async fn dispatch_inner(
        self: &Arc<Self>,
        packet: Packet,
        channel: CallChannel,
    ) -> Result<Value, String> {
        match packet {
            Packet::Status { .. } => serde_json::to_value(GatewayStatus {
                pid: std::process::id(),
                sessions: self.sessions.read().await.len(),
                idle_ms: self.config.idle_timeout.as_millis() as u64,
                runtime: "rust",
            })
            .map_err(|error| error.to_string()),
            Packet::Catalog { .. } => {
                serde_json::to_value(self.catalog.as_ref()).map_err(|error| error.to_string())
            }
            Packet::Stop { .. } => {
                self.stopping.store(true, Ordering::Release);
                let shutdown = self.shutdown.clone();
                tokio::spawn(async move {
                    tokio::time::sleep(Duration::from_millis(30)).await;
                    shutdown.cancel();
                });
                Ok(serde_json::json!({ "stopped": true }))
            }
            Packet::Open { client, .. } => self.open(client, channel).await,
            Packet::Close { session_id, .. } => self.close(&session_id).await,
            Packet::Call {
                session_id,
                name,
                args,
                timeout_ms,
                ..
            } => {
                self.call(&session_id, name, args, timeout_ms, channel)
                    .await
            }
        }
    }

    async fn open(
        self: &Arc<Self>,
        client: Option<String>,
        channel: CallChannel,
    ) -> Result<Value, String> {
        let slot = self.slots.clone().try_acquire_owned().map_err(|_| {
            "Gateway session limit (8); close an existing session first".to_string()
        })?;
        let name = client
            .filter(|value| !value.is_empty())
            .map(|value| {
                format!(
                    "{} via macos-computer-use-gateway",
                    truncate_chars(&value, 60)
                )
            })
            .unwrap_or_else(|| "macos-computer-use-gateway".to_string());
        let (service, peer, child, pid, current) = create_inner_client(&self.config, name).await?;
        let id = Uuid::new_v4().to_string();
        let session = Arc::new(Session {
            peer,
            service: Mutex::new(Some(service)),
            child: Mutex::new(Some(child)),
            queue: Mutex::new(()),
            current,
            active: AtomicUsize::new(0),
            last_used: AtomicU64::new(self.tick()),
            _slot: slot,
        });
        if channel.cancelled.is_cancelled() {
            session.close().await;
            return Err("Session opener disconnected".to_string());
        }
        self.sessions.write().await.insert(id.clone(), session);
        serde_json::to_value(OpenedSession {
            session_id: id,
            server_pid: pid,
            daemon_pid: std::process::id(),
            idle_timeout_ms: self.config.idle_timeout.as_millis() as u64,
        })
        .map_err(|error| error.to_string())
    }

    async fn close(&self, session_id: &str) -> Result<Value, String> {
        let session = self
            .sessions
            .write()
            .await
            .remove(session_id)
            .ok_or_else(session_not_found)?;
        session.close().await;
        serde_json::to_value(rmcp::model::CallToolResult::success(vec![
            rmcp::model::ContentBlock::text("{\"closed\":true}"),
        ]))
        .map_err(|error| error.to_string())
    }

    async fn call(
        &self,
        session_id: &str,
        name: String,
        args: serde_json::Map<String, Value>,
        timeout_ms: u64,
        channel: CallChannel,
    ) -> Result<Value, String> {
        if !self.catalog.iter().any(|tool| tool.name == name) {
            return Err("Unknown gateway operation/tool".to_string());
        }
        let session = self
            .sessions
            .read()
            .await
            .get(session_id)
            .cloned()
            .ok_or_else(session_not_found)?;
        session.active.fetch_add(1, Ordering::Relaxed);
        let _active = ActiveCall { session: &session };
        let queue = tokio::select! {
            _ = channel.cancelled.cancelled() => {
                return Err("request_abandoned: queued action was not dispatched".to_string());
            }
            guard = session.queue.lock() => guard,
        };
        if channel.cancelled.is_cancelled() {
            drop(queue);
            return Err("request_abandoned: queued action was not dispatched".to_string());
        }
        if session.dead() {
            drop(queue);
            return Err(session_lost());
        }

        *session.current.write().await = Some(channel.clone());
        let result = call_inner(&session.peer, name, args, timeout_ms, &channel).await;
        *session.current.write().await = None;
        session.last_used.store(self.tick(), Ordering::Relaxed);
        drop(queue);

        match result {
            Ok(value) => serde_json::to_value(value).map_err(|error| error.to_string()),
            Err(_error) if session.dead() => Err(session_lost()),
            Err(error) => Err(error),
        }
    }

    async fn sweep_idle(self: Arc<Self>) {
        let cadence = self.config.idle_timeout.min(Duration::from_secs(60));
        let mut interval = tokio::time::interval(cadence);
        interval.tick().await;
        loop {
            tokio::select! {
                _ = self.shutdown.cancelled() => break,
                _ = interval.tick() => {
                    let now = self.tick();
                    let idle_ms = self.config.idle_timeout.as_millis() as u64;
                    let expired = {
                        let sessions = self.sessions.read().await;
                        sessions.iter().filter_map(|(id, session)| {
                            (session.active.load(Ordering::Relaxed) == 0
                                && now.saturating_sub(session.last_used.load(Ordering::Relaxed)) > idle_ms)
                                .then_some(id.clone())
                        }).collect::<Vec<_>>()
                    };
                    for id in expired {
                        if let Some(session) = self.sessions.write().await.remove(&id) {
                            self.telemetry.event(Level::Info, "session_expired", None).emit();
                            tokio::spawn(async move { session.close().await; });
                        }
                    }
                }
            }
        }
    }

    async fn close_all(&self) {
        let sessions = self
            .sessions
            .write()
            .await
            .drain()
            .map(|(_, session)| session)
            .collect::<Vec<_>>();
        for session in sessions {
            session.close().await;
        }
    }
}

async fn call_inner(
    peer: &Peer<RoleClient>,
    name: String,
    args: serde_json::Map<String, Value>,
    timeout_ms: u64,
    channel: &CallChannel,
) -> Result<rmcp::model::CallToolResult, String> {
    let params = CallToolRequestParams::new(name).with_arguments(args);
    let request = ClientRequest::CallToolRequest(CallToolRequest::new(params));
    let options = PeerRequestOptions::with_timeout(Duration::from_millis(timeout_ms.max(1)))
        .reset_timeout_on_progress();
    let handle = peer
        .send_cancellable_request(request, options)
        .await
        .map_err(|error| error.to_string())?;
    let request_id = handle.id.clone();
    let response = handle.await_response();
    tokio::pin!(response);
    let result = tokio::select! {
        result = &mut response => result.map_err(|error| error.to_string())?,
        _ = channel.cancelled.cancelled() => {
            let _ = peer.notify_cancelled(CancelledNotificationParam::new(
                Some(request_id),
                Some("gateway requester disconnected".to_string()),
            )).await;
            return Err("Gateway request cancelled; active action outcome may be unknown. Do not replay.".to_string());
        }
    };
    match result {
        ServerResult::CallToolResult(value) => Ok(value),
        _ => Err("Gateway session server returned an unexpected response".to_string()),
    }
}

async fn create_inner_client(
    config: &Config,
    name: String,
) -> Result<
    (
        InnerService,
        Peer<RoleClient>,
        tokio::process::Child,
        u32,
        Arc<RwLock<Option<CallChannel>>>,
    ),
    String,
> {
    let current = Arc::new(RwLock::new(None));
    let handler = BridgeClient {
        name,
        current: current.clone(),
    };
    let mut command = tokio::process::Command::new(&config.node);
    command
        .arg(&config.legacy_server)
        .env("MACOS_COMPUTER_USE_TASK_ID", Uuid::new_v4().to_string())
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::inherit())
        .kill_on_drop(true);
    let mut child = command.spawn().map_err(|error| error.to_string())?;
    let pid = child
        .id()
        .ok_or_else(|| "legacy server started without a process id".to_string())?;
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| "legacy server stdout was not piped".to_string())?;
    let stdin = child
        .stdin
        .take()
        .ok_or_else(|| "legacy server stdin was not piped".to_string())?;
    let service = handler
        .serve((stdout, stdin))
        .await
        .map_err(|error| error.to_string())?;
    let peer = service.peer().clone();
    Ok((service, peer, child, pid, current))
}

async fn load_catalog(config: &Config, telemetry: &Telemetry) -> Result<Vec<Tool>, String> {
    telemetry
        .event(Level::Warn, "compatibility_fallback", None)
        .label("component", SafeLabel::from_static("legacy_server_catalog"))
        .emit();
    let (mut service, peer, mut child, _, _) =
        create_inner_client(config, "macos-computer-use-gateway".to_string()).await?;
    let tools = peer
        .list_all_tools()
        .await
        .map_err(|error| error.to_string())?;
    let _ = service.close_with_timeout(Duration::from_secs(3)).await;
    if tokio::time::timeout(Duration::from_secs(2), child.wait())
        .await
        .is_err()
    {
        let _ = child.kill().await;
        let _ = child.wait().await;
    }
    Ok(tools)
}

pub async fn run(config: Config, telemetry: Telemetry) -> Result<(), GatewayError> {
    config.prepare_private_directory()?;
    let catalog = load_catalog(&config, &telemetry)
        .await
        .map_err(GatewayError::Daemon)?;
    let listener = UnixListener::bind(&config.socket_path)?;
    std::fs::set_permissions(&config.socket_path, std::fs::Permissions::from_mode(0o600))?;
    let state = Arc::new(DaemonState {
        config: config.clone(),
        catalog: Arc::new(catalog),
        sessions: RwLock::new(HashMap::new()),
        slots: Arc::new(Semaphore::new(MAX_SESSIONS)),
        stopping: AtomicBool::new(false),
        shutdown: CancellationToken::new(),
        started: Instant::now(),
        telemetry: telemetry.clone(),
    });
    tokio::spawn(state.clone().sweep_idle());
    install_signal_shutdown(state.shutdown.clone());
    telemetry
        .event(Level::Info, "gateway_daemon_ready", None)
        .count("tools", state.catalog.len() as u64)
        .emit();

    loop {
        tokio::select! {
            _ = state.shutdown.cancelled() => break,
            accepted = listener.accept() => {
                let (stream, _) = accepted?;
                let state = state.clone();
                tokio::spawn(async move {
                    if let Err(error) = handle_connection(stream, state.clone()).await {
                        state.telemetry.event(Level::Warn, "gateway_connection_failed", None)
                            .label("errorCode", SafeLabel::new(classify_error(&error.to_string())).unwrap())
                            .emit();
                    }
                });
            }
        }
    }
    state.close_all().await;
    drop(listener);
    let _ = std::fs::remove_file(&config.socket_path);
    Ok(())
}

async fn handle_connection(
    stream: UnixStream,
    state: Arc<DaemonState>,
) -> Result<(), GatewayError> {
    let mut framed = Framed::new(stream, LinesCodec::new_with_max_length(MAX_MESSAGE_BYTES));
    let first = tokio::time::timeout(Duration::from_secs(10), framed.next())
        .await
        .map_err(|_| GatewayError::Timeout(Duration::from_secs(10)))?
        .ok_or(GatewayError::Disconnected)?
        .map_err(|error| GatewayError::Frame(error.to_string()))?;
    let packet = serde_json::from_str::<Packet>(&first)?;
    let (mut sink, mut stream) = framed.split();
    let (outgoing, mut messages) = mpsc::unbounded_channel::<DaemonMessage>();
    let answers = Arc::new(Mutex::new(
        HashMap::<u64, oneshot::Sender<ElicitResult>>::new(),
    ));
    let cancelled = CancellationToken::new();
    let channel = CallChannel {
        outgoing: outgoing.clone(),
        answers: answers.clone(),
        next_elicitation: Arc::new(AtomicU64::new(0)),
        cancelled: cancelled.clone(),
    };
    let reader_cancelled = cancelled.clone();
    let reader = tokio::spawn(async move {
        while let Some(line) = stream.next().await {
            let Ok(line) = line else { break };
            let Ok(answer) = serde_json::from_str::<ElicitAnswer>(&line) else {
                continue;
            };
            let Ok(result) = serde_json::from_value::<ElicitResult>(answer.result) else {
                continue;
            };
            if let Some(sender) = answers.lock().await.remove(&answer.id) {
                let _ = sender.send(result);
            }
        }
        reader_cancelled.cancel();
    });
    let writer_cancelled = cancelled.clone();
    let writer = tokio::spawn(async move {
        while let Some(message) = messages.recv().await {
            let final_reply = matches!(message, DaemonMessage::Reply { .. });
            let encoded = match serde_json::to_string(&message) {
                Ok(value) => value,
                Err(_) => break,
            };
            if sink.send(encoded).await.is_err() || final_reply {
                break;
            }
        }
        writer_cancelled.cancel();
    });

    let reply = match state.dispatch(packet, channel).await {
        Ok(value) => DaemonMessage::success(value)?,
        Err(error) => DaemonMessage::failure(error),
    };
    let _ = outgoing.send(reply);
    drop(outgoing);
    let _ = tokio::time::timeout(Duration::from_secs(2), writer).await;
    reader.abort();
    cancelled.cancel();
    Ok(())
}

fn install_signal_shutdown(shutdown: CancellationToken) {
    tokio::spawn(async move {
        let mut terminate =
            tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
                .expect("SIGTERM handler");
        tokio::select! {
            _ = tokio::signal::ctrl_c() => {},
            _ = terminate.recv() => {},
        }
        shutdown.cancel();
    });
}

fn packet_trace(packet: &Packet) -> &TraceContext {
    match packet {
        Packet::Catalog { trace }
        | Packet::Open { trace, .. }
        | Packet::Call { trace, .. }
        | Packet::Close { trace, .. }
        | Packet::Status { trace }
        | Packet::Stop { trace } => trace,
    }
}

fn packet_operation(packet: &Packet) -> String {
    match packet {
        Packet::Catalog { .. } => "gateway.catalog".to_string(),
        Packet::Open { .. } => "gateway.session_open".to_string(),
        Packet::Call { name, .. } => format!("gateway.{name}"),
        Packet::Close { .. } => "gateway.session_close".to_string(),
        Packet::Status { .. } => "gateway.status".to_string(),
        Packet::Stop { .. } => "gateway.stop".to_string(),
    }
}

fn session_not_found() -> String {
    "session_not_found: call session_open for a new session. Previous bindings are unavailable; observe before continuing.".to_string()
}

fn session_lost() -> String {
    "session_lost: runtime exited; do not replay. Close this session and open a new one."
        .to_string()
}

fn truncate_chars(value: &str, limit: usize) -> String {
    value.chars().take(limit).collect()
}

pub(crate) fn classify_error(error: &str) -> String {
    error
        .split([':', ' '])
        .find(|part| {
            !part.is_empty()
                && part.len() <= 64
                && part.bytes().all(mcu_protocol::is_safe_label_byte)
        })
        .unwrap_or("gateway_error")
        .to_ascii_lowercase()
}
