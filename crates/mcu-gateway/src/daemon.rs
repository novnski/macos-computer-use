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
    wire::{DaemonMessage, ElicitAnswer, GatewayStatus, OpenedSession, Packet, RuntimePacket},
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
        let operation = match &packet {
            Packet::Call { name, .. } if !self.catalog.iter().any(|tool| tool.name == *name) => {
                "gateway.unknown".to_string()
            }
            _ => packet_operation(&packet),
        };
        let span_label =
            SafeLabel::new(operation).unwrap_or_else(|| SafeLabel::from_static("unknown"));
        let span = self.telemetry.span(span_label, trace.clone());
        let result = self.dispatch_inner(packet, channel, trace).await;
        match &result {
            Ok(value) if value.get("isError").and_then(Value::as_bool) == Some(true) => {
                span.finish(Outcome::Error, Some(SafeLabel::from_static("tool_error")));
            }
            Ok(_) => span.finish(Outcome::Success, None),
            Err(error) => span.finish(Outcome::Error, SafeLabel::new(classify_error(error))),
        }
        result
    }

    async fn dispatch_inner(
        self: &Arc<Self>,
        packet: Packet,
        channel: CallChannel,
        trace: TraceContext,
    ) -> Result<Value, String> {
        match packet {
            Packet::Status { .. } => serde_json::to_value(GatewayStatus {
                pid: std::process::id(),
                sessions: self.sessions.read().await.len(),
                idle_ms: self.config.idle_timeout.as_millis() as u64,
                runtime: "rust",
                session_runtime: crate::runtime::SessionRuntime::NAME,
                runtime_identity: self.config.runtime_identity.clone(),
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
                self.call(&session_id, name, args, timeout_ms, channel, trace)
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
        let id = Uuid::new_v4().to_string();
        let (service, peer, child, pid, current) =
            create_inner_client(&self.config, name, &id).await?;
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
        trace: TraceContext,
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
        let result = call_inner(&session.peer, name, args, timeout_ms, &channel, trace).await;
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

// Connection/runtime mechanics are composed here to keep authored source files reviewable.
include!("daemon_runtime.inc.rs");
