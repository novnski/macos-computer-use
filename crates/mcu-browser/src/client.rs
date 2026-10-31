use std::{
    collections::HashMap,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering},
    },
    time::Duration,
};

use futures::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::sync::{broadcast, mpsc, oneshot};
use tokio_tungstenite::{
    connect_async_with_config,
    tungstenite::{Message, client::IntoClientRequest, protocol::WebSocketConfig},
};
use tokio_util::sync::CancellationToken;

use crate::{
    BrowserControl, BrowserEndpoint, BrowserError, BrowserFuture, BrowserRequest, BrowserScope,
    BrowserTransport, MAX_PENDING_REQUESTS,
    registry::{probe_status, valid_endpoint},
    valid_identity, validate_request_mode,
};

static CONNECTION_TASKS: AtomicUsize = AtomicUsize::new(0);
pub(crate) fn pending_connections() -> usize {
    CONNECTION_TASKS.load(Ordering::Acquire)
}
struct ConnectionGuard;
impl ConnectionGuard {
    fn begin() -> Self {
        CONNECTION_TASKS.fetch_add(1, Ordering::AcqRel);
        Self
    }
}
impl Drop for ConnectionGuard {
    fn drop(&mut self) {
        CONNECTION_TASKS.fetch_sub(1, Ordering::AcqRel);
    }
}

type Reply = oneshot::Sender<Result<Value, BrowserError>>;
type Pending = Arc<Mutex<HashMap<u64, Reply>>>;

// The current host emits metadata replies only. Future transfer support must opt into a
// separately reviewed budget instead of allowing an 80 MiB body reservation on this connection.
pub(crate) const MAX_ROUTED_PACKET: usize = 2 * 1024 * 1024;
// 16 MiB download bytes expand to ~21.4 MiB in base64, plus bounded JSON metadata.
pub(crate) const MAX_CONTENT_PACKET: usize = 24 * 1024 * 1024;

/// One connection has immutable task/tab/profile scope. The transport is never reconnected or
/// replayed automatically. Every uncertain terminal result requires a new observation.
pub struct BrowserClient {
    scope: BrowserScope,
    outgoing: mpsc::Sender<Message>,
    pending: Pending,
    events: broadcast::Sender<Value>,
    sequence: AtomicU64,
    stopped: CancellationToken,
    content: bool,
    tab_closed: Arc<AtomicBool>,
}

struct RequestGuard {
    id: u64,
    pending: Pending,
    stopped: CancellationToken,
    complete: bool,
}

impl Drop for RequestGuard {
    fn drop(&mut self) {
        self.pending
            .lock()
            .expect("browser pending lock")
            .remove(&self.id);
        if !self.complete {
            self.stopped.cancel();
        }
    }
}

pub(crate) fn websocket_config() -> WebSocketConfig {
    WebSocketConfig::default()
        .max_message_size(Some(MAX_ROUTED_PACKET))
        .max_frame_size(Some(MAX_ROUTED_PACKET))
        .max_write_buffer_size(MAX_ROUTED_PACKET + 256 * 1024)
}

impl BrowserClient {
    pub async fn connect(
        endpoint: &BrowserEndpoint,
        tab_id: Option<i64>,
        task_id: &str,
    ) -> Result<Self, BrowserError> {
        Self::connect_mode(endpoint, tab_id, task_id, false).await
    }

    pub async fn connect_content(
        endpoint: &BrowserEndpoint,
        tab_id: Option<i64>,
        task_id: &str,
    ) -> Result<Self, BrowserError> {
        Self::connect_content_scoped(
            endpoint,
            tab_id,
            task_id,
            task_id,
            endpoint
                .policy_identity
                .as_deref()
                .ok_or(BrowserError::Policy("browser_policy_unavailable"))?,
        )
        .await
    }

    pub async fn connect_content_scoped(
        endpoint: &BrowserEndpoint,
        tab_id: Option<i64>,
        task_id: &str,
        session_id: &str,
        authority: &str,
    ) -> Result<Self, BrowserError> {
        if endpoint.protocol_version < 4 || endpoint.cleanup_protocol_version != 1 {
            return Err(BrowserError::Policy("extension_update_required"));
        }
        if !endpoint.policy_ready {
            return Err(BrowserError::Policy("browser_policy_unavailable"));
        }
        Self::connect_mode_session(
            endpoint,
            tab_id,
            task_id,
            true,
            session_id,
            Some(authority),
            None,
        )
        .await
    }

    pub(crate) async fn connect_content_resource_scoped(
        endpoint: &BrowserEndpoint,
        tab_id: Option<i64>,
        task_id: &str,
        session_id: &str,
        authority: &str,
        resource: &str,
    ) -> Result<Self, BrowserError> {
        if endpoint.protocol_version < 4 || endpoint.cleanup_protocol_version != 1 {
            return Err(BrowserError::Policy("extension_update_required"));
        }
        if !endpoint.policy_ready {
            return Err(BrowserError::Policy("browser_policy_unavailable"));
        }
        Self::connect_mode_session(
            endpoint,
            tab_id,
            task_id,
            true,
            session_id,
            Some(authority),
            Some(resource),
        )
        .await
    }

    async fn connect_mode(
        endpoint: &BrowserEndpoint,
        tab_id: Option<i64>,
        task_id: &str,
        content: bool,
    ) -> Result<Self, BrowserError> {
        Self::connect_mode_session(endpoint, tab_id, task_id, content, task_id, None, None).await
    }

    async fn connect_mode_session(
        endpoint: &BrowserEndpoint,
        tab_id: Option<i64>,
        task_id: &str,
        content: bool,
        session_id: &str,
        authority: Option<&str>,
        resource: Option<&str>,
    ) -> Result<Self, BrowserError> {
        if !valid_identity(session_id) {
            return Err(BrowserError::Scope("invalid operator session".into()));
        }
        if !valid_identity(task_id)
            || !valid_endpoint(endpoint, task_id)
            || tab_id.is_some_and(|tab| tab <= 0 || tab > i32::MAX as i64)
        {
            return Err(BrowserError::Scope(
                "invalid or foreign endpoint/task/tab identity".into(),
            ));
        }
        if !probe_status(endpoint).await {
            return Err(BrowserError::Unavailable(
                "host identity/status probe failed".into(),
            ));
        }
        let url = match tab_id {
            Some(tab) => format!("ws://127.0.0.1:{}/cdp?tabId={tab}", endpoint.port),
            None => format!("ws://127.0.0.1:{}/cdp", endpoint.port),
        };
        let mut request = url
            .into_client_request()
            .map_err(|_| BrowserError::Transport("invalid loopback endpoint".into()))?;
        if content {
            request.headers_mut().insert(
                "x-macos-computer-use-content",
                "1".parse().expect("static header"),
            );
        }
        if content {
            request.headers_mut().insert(
                "x-macos-computer-use-session",
                session_id
                    .parse()
                    .map_err(|_| BrowserError::Scope("invalid operator session".into()))?,
            );
        }
        if let Some(authority) = authority {
            request.headers_mut().insert(
                "x-macos-computer-use-engine",
                authority
                    .parse()
                    .map_err(|_| BrowserError::Scope("invalid engine identity".into()))?,
            );
        }
        if let Some(resource) = resource {
            request.headers_mut().insert(
                "x-macos-computer-use-resource",
                resource
                    .parse()
                    .map_err(|_| BrowserError::Scope("invalid resource lease header".into()))?,
            );
        }
        request.headers_mut().insert(
            "Authorization",
            format!("Bearer {}", endpoint.token)
                .parse()
                .map_err(|_| BrowserError::Scope("invalid endpoint credential".into()))?,
        );
        request.headers_mut().insert(
            "x-macos-computer-use-task",
            task_id
                .parse()
                .map_err(|_| BrowserError::Scope("invalid task identity".into()))?,
        );
        let (socket, _) = tokio::time::timeout(
            Duration::from_secs(10),
            connect_async_with_config(
                request,
                Some(if content {
                    websocket_config()
                        .max_message_size(Some(MAX_CONTENT_PACKET))
                        .max_frame_size(Some(MAX_CONTENT_PACKET))
                        .max_write_buffer_size(MAX_CONTENT_PACKET + 256 * 1024)
                } else {
                    websocket_config()
                }),
                true,
            ),
        )
        .await
        .map_err(|_| BrowserError::Unavailable("connection timed out".into()))?
        .map_err(|_| BrowserError::Unavailable("authenticated connection failed".into()))?;
        let (mut sink, mut source) = socket.split();
        let (outgoing, mut inbound) = mpsc::channel::<Message>(MAX_PENDING_REQUESTS);
        let pending: Pending = Arc::new(Mutex::new(HashMap::new()));
        let (events, _) = broadcast::channel(64);
        let stopped = CancellationToken::new();
        let read_pending = pending.clone();
        let read_events = events.clone();
        let read_stop = stopped.clone();
        let tab_closed = Arc::new(AtomicBool::new(false));
        let read_closed = tab_closed.clone();
        let connection_guard = ConnectionGuard::begin();
        tokio::spawn(async move {
            let _connection_guard = connection_guard;
            loop {
                tokio::select! {
                    biased;
                    _ = read_stop.cancelled() => break,
                    message = inbound.recv() => {
                        let Some(message) = message else { break };
                        let sent = tokio::select! {
                            biased;
                            _ = read_stop.cancelled() => false,
                            result = tokio::time::timeout(Duration::from_secs(10), sink.send(message)) => matches!(result, Ok(Ok(()))),
                        };
                        if !sent { break; }
                    }
                    incoming = source.next() => {
                        match incoming {
                            Some(Ok(Message::Text(text))) => {
                                let Ok(packet) = serde_json::from_str::<Value>(&text) else { break };
                                if let Some(id) = packet.get("id").and_then(Value::as_u64) {
                                    // A malformed reply cannot establish a command's outcome.
                                    // Leave its sender pending so shutdown reports uncertainty.
                                    let result = match (packet.get("result"), packet.get("error")) {
                                        (Some(result), None) => Ok(result.clone()),
                                        (None, Some(error)) if error.is_object() => {
                                            let Some(code) = error["code"].as_i64() else { break };
                                            Err(match code {
                                                -32040 => BrowserError::Policy("browser_policy_unavailable"),
                                                -32041 => BrowserError::Policy("browser_stopped_by_user"),
                                                _ => BrowserError::Remote { code },
                                            })
                                        }
                                        _ => break,
                                    };
                                    if let Some(reply) = read_pending.lock().expect("browser pending lock").remove(&id) {
                                        let _ = reply.send(result);
                                    }
                                    if read_closed.load(Ordering::Acquire)&&read_pending.lock().expect("browser pending lock").is_empty(){break;}
                                } else if packet["method"].is_string() && text.len() <= 256 * 1024 {
                                    let detached=content&&tab_id.is_some_and(|id|packet["method"]=="Target.detachedFromTarget"&&packet["params"]["sessionId"]==format!("tab-{id}"));
                                    if detached{read_closed.store(true,Ordering::Release);}
                                    let _ = read_events.send(packet);
                                    if detached&&read_pending.lock().expect("browser pending lock").is_empty(){break;}
                                } else { break; }
                            }
                            Some(Ok(Message::Ping(_) | Message::Pong(_))) => {
                                if !matches!(tokio::time::timeout(Duration::from_secs(1), sink.flush()).await, Ok(Ok(()))) { break; }
                            }
                            _ => break,
                        }
                    }
                }
            }
            read_stop.cancel();
            for (_, reply) in read_pending.lock().expect("browser pending lock").drain() {
                let _ = reply.send(Err(BrowserError::Uncertain("connection closed".into())));
            }
            let _ = read_events.send(
                json!({"method":"MacOSComputerUse.transportClosed","params":{"uncertain":true}}),
            );
            let _ = tokio::time::timeout(Duration::from_secs(1), sink.close()).await;
        });
        Ok(Self {
            scope: BrowserScope {
                task_id: task_id.into(),
                tab_id,
                endpoint_id: endpoint.id.clone(),
            },
            outgoing,
            pending,
            events,
            sequence: AtomicU64::new(0),
            stopped,
            content,
            tab_closed,
        })
    }

    pub async fn call(
        &self,
        request: BrowserRequest,
        control: BrowserControl,
    ) -> Result<Value, BrowserError> {
        let deadline = tokio::time::Instant::now()
            .checked_add(control.deadline)
            .ok_or_else(|| BrowserError::Transport("invalid request deadline".into()))?;
        validate_request_mode(&request, self.content)?;
        if control.cancellation.is_cancelled() {
            return Err(BrowserError::Cancelled);
        }
        if control.deadline.is_zero() {
            return Err(BrowserError::Timeout);
        }
        if self.is_closed() {
            return Err(BrowserError::Unavailable("connection closed".into()));
        }
        let permit = tokio::select! {
            biased;
            _ = control.cancellation.cancelled() => return Err(BrowserError::Cancelled),
            _ = self.stopped.cancelled() => return Err(BrowserError::Unavailable("connection closed".into())),
            _ = tokio::time::sleep_until(deadline) => return Err(BrowserError::Timeout),
            permit = self.outgoing.reserve() => permit.map_err(|_| BrowserError::Unavailable("connection closed".into()))?,
        };
        let id = self
            .sequence
            .fetch_add(1, Ordering::Relaxed)
            .checked_add(1)
            .ok_or_else(|| BrowserError::Transport("CDP id exhausted".into()))?;
        let mut packet = json!({"id": id, "method": request.method, "params": request.params});
        if let Some(session) = request.session_id {
            packet["sessionId"] = json!(session);
        }
        let encoded = serde_json::to_string(&packet)
            .map_err(|_| BrowserError::Transport("CDP encoding failed".into()))?;
        if id >= (1_u64 << 53) {
            self.stopped.cancel();
            return Err(BrowserError::Transport("CDP id exhausted".into()));
        }
        if control.cancellation.is_cancelled() {
            return Err(BrowserError::Cancelled);
        }
        if tokio::time::Instant::now() >= deadline {
            return Err(BrowserError::Timeout);
        }
        let (reply, receive) = oneshot::channel();
        {
            let mut pending = self.pending.lock().expect("browser pending lock");
            if pending.len() >= MAX_PENDING_REQUESTS {
                return Err(BrowserError::Busy);
            }
            pending.insert(id, reply);
        }
        let mut guard = RequestGuard {
            id,
            pending: self.pending.clone(),
            stopped: self.stopped.clone(),
            complete: false,
        };
        permit.send(Message::Text(encoded.into()));
        let result = tokio::select! {
            biased;
            result = receive => result.unwrap_or_else(|_| Err(BrowserError::Uncertain("response channel closed".into()))),
            _ = control.cancellation.cancelled() => Err(BrowserError::Uncertain("request canceled after enqueue".into())),
            _ = tokio::time::sleep_until(deadline) => Err(BrowserError::Uncertain("request timed out after enqueue".into())),
            _ = self.stopped.cancelled() => Err(BrowserError::Uncertain("connection closed".into())),
        };
        // Remote errors are terminal replies too; only uncertain outcomes poison the connection.
        guard.complete = !matches!(&result, Err(BrowserError::Uncertain(_)));
        result
    }

    pub fn is_closed(&self) -> bool {
        self.stopped.is_cancelled() || self.tab_closed.load(Ordering::Acquire)
    }
}

impl BrowserTransport for BrowserClient {
    fn scope(&self) -> &BrowserScope {
        &self.scope
    }
    fn request(&self, request: BrowserRequest, control: BrowserControl) -> BrowserFuture<'_> {
        Box::pin(self.call(request, control))
    }
    fn events(&self) -> broadcast::Receiver<Value> {
        self.events.subscribe()
    }
    fn close(&self) {
        self.stopped.cancel();
    }
}

impl Drop for BrowserClient {
    fn drop(&mut self) {
        self.stopped.cancel();
    }
}
