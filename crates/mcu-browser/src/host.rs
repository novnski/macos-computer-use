//! Native host entrypoint. Nothing uses an installed Node/Bun/Swift helper at runtime.

use std::{
    collections::{HashMap, HashSet},
    io::{self, Read as _},
    pin::Pin,
    sync::{Arc, Mutex},
    task::{Context, Poll},
    time::Duration,
};

use futures::{SinkExt, StreamExt};
use mcu_telemetry::{Level, Telemetry};
use serde_json::{Value, json};
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, ReadBuf},
    net::{TcpListener, TcpStream},
    sync::{Semaphore, mpsc},
    task::JoinSet,
};
use tokio_tungstenite::{accept_async_with_config, tungstenite::Message};
use tokio_util::sync::CancellationToken;

use crate::{
    BrowserEndpoint, BrowserRequest, IsolatedProfile, MAX_CLIENTS, MAX_PENDING_REQUESTS,
    client::websocket_config, native, registry::RegistryGuard, valid_identity, validate_request,
};

const MAX_HTTP_HEADER: usize = 16 * 1024;
const MAX_ROUTED_PACKET: usize = 2 * 1024 * 1024;

struct ClientSlot {
    outgoing: mpsc::Sender<Value>,
    pending: HashSet<u64>,
    stopped: CancellationToken,
}

struct State {
    endpoint: BrowserEndpoint,
    clients: Mutex<HashMap<String, ClientSlot>>,
    native: mpsc::Sender<Value>,
    stopped: CancellationToken,
    telemetry: Telemetry,
}

fn authenticated(provided: &[u8], expected: &str) -> bool {
    let Some(provided) = provided.strip_prefix(b"Bearer ") else {
        return false;
    };
    if provided.len() != expected.len() {
        return false;
    }
    provided
        .iter()
        .zip(expected.as_bytes())
        .fold(0_u8, |difference, (a, b)| difference | (a ^ b))
        == 0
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
    let mut input = native::stdin_pipe()?;
    let hello = tokio::time::timeout(Duration::from_secs(15), native::read_packet(&mut input))
        .await
        .map_err(|_| io::Error::new(io::ErrorKind::TimedOut, "native hello timed out"))??
        .ok_or_else(|| io::Error::new(io::ErrorKind::UnexpectedEof, "native hello missing"))?;
    let instance = hello["instanceId"]
        .as_str()
        .filter(|id| valid_identity(id))
        .ok_or_else(|| io::Error::other("invalid native instance identity"))?;
    let protocol_version = hello["protocolVersion"].as_u64().unwrap_or(1);
    if hello["type"] != "hello" || !(1..=3).contains(&protocol_version) {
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
    });
    let writer_stop = stopped.clone();
    let mut output = native::stdout_pipe()?;
    native::write_packet(
        &mut output,
        &json!({"type": "ready"}),
        protocol_version as u32,
    )
    .await?;
    let writer = tokio::spawn(async move {
        loop {
            let packet = tokio::select! {
                biased;
                _ = writer_stop.cancelled() => break,
                packet = native_rx.recv() => match packet { Some(packet) => packet, None => break },
            };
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
                native::write_packet(&mut output, &packet, protocol_version as u32).await?;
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
                Some(Ok(Some(packet))) => route_native(&state, packet),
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

fn route_native(state: &State, packet: Value) {
    if packet["type"] != "cdp" {
        return;
    }
    let Some(client_id) = packet["clientId"].as_str() else {
        return;
    };
    let Some(message) = packet.get("message").filter(|message| message.is_object()) else {
        return;
    };
    let mut clients = state.clients.lock().expect("browser clients lock");
    let Some(client) = clients.get_mut(client_id) else {
        return;
    };
    if let Some(id) = message["id"].as_u64() {
        if !client.pending.remove(&id) {
            return;
        }
        if message.get("result").is_none() && !message["error"].is_object() {
            client.stopped.cancel();
            return;
        }
    } else if !message["method"]
        .as_str()
        .is_some_and(|method| method.starts_with("Target."))
    {
        return;
    }
    if serde_json::to_vec(message).is_ok_and(|bytes| bytes.len() <= MAX_ROUTED_PACKET)
        && client.outgoing.try_send(message.clone()).is_ok()
    {
        return;
    }
    // A slow peer cannot retain unbounded response/event content or silently lose an event.
    client.stopped.cancel();
}

struct PrefixedStream {
    prefix: std::io::Cursor<Vec<u8>>,
    socket: TcpStream,
}

impl AsyncRead for PrefixedStream {
    fn poll_read(
        mut self: Pin<&mut Self>,
        context: &mut Context<'_>,
        buffer: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        if self.prefix.position() < self.prefix.get_ref().len() as u64 {
            return Pin::new(&mut self.prefix).poll_read(context, buffer);
        }
        Pin::new(&mut self.socket).poll_read(context, buffer)
    }
}
impl AsyncWrite for PrefixedStream {
    fn poll_write(
        mut self: Pin<&mut Self>,
        context: &mut Context<'_>,
        bytes: &[u8],
    ) -> Poll<io::Result<usize>> {
        Pin::new(&mut self.socket).poll_write(context, bytes)
    }
    fn poll_flush(mut self: Pin<&mut Self>, context: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.socket).poll_flush(context)
    }
    fn poll_shutdown(mut self: Pin<&mut Self>, context: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.socket).poll_shutdown(context)
    }
}

struct Handshake {
    task_id: String,
    tab_id: Option<i64>,
}

async fn serve(mut socket: TcpStream, state: Arc<State>) {
    let handshake = tokio::time::timeout(Duration::from_secs(5), async {
        let mut bytes = Vec::new();
        loop {
            let mut part = [0_u8; 1024];
            let count = socket.read(&mut part).await?;
            if count == 0 { return Err(io::Error::other("incomplete HTTP request")); }
            bytes.extend_from_slice(&part[..count]);
            if bytes.len() > MAX_HTTP_HEADER { return Err(io::Error::other("HTTP headers too large")); }
            if bytes.windows(4).any(|part| part == b"\r\n\r\n") { break; }
        }
        let mut headers = [httparse::EMPTY_HEADER; 48];
        let mut request = httparse::Request::new(&mut headers);
        request.parse(&bytes).map_err(|_| io::Error::other("invalid HTTP request"))?;
        let header = |name: &str| -> Option<&[u8]> {
            let mut matching = request.headers.iter().filter(|header| header.name.eq_ignore_ascii_case(name));
            let first = matching.next()?.value;
            if matching.next().is_some() { None } else { Some(first) }
        };
        let has_origin = request.headers.iter().any(|header| header.name.eq_ignore_ascii_case("origin"));
        if request.method != Some("GET") || request.version != Some(1) || has_origin
            || !header("authorization").is_some_and(|value| authenticated(value, &state.endpoint.token)) {
            socket.write_all(b"HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").await?;
            return Ok(None);
        }
        if request.path == Some("/status") && header("upgrade").is_none() {
            let body = json!({"connected":true,"pid":state.endpoint.pid,"instanceId":state.endpoint.id,
                "protocolVersion":state.endpoint.protocol_version,"transportOnly":true}).to_string();
            socket.write_all(format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nCache-Control: no-store\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).as_bytes()).await?;
            return Ok(None);
        }
        let path = request.path.unwrap_or("");
        let tab_id = if path == "/cdp" { None }
            else if let Some(tab) = path.strip_prefix("/cdp?tabId=") {
                let tab: i64 = tab.parse().map_err(|_| io::Error::other("invalid tab scope"))?;
                if tab <= 0 || tab > i32::MAX as i64 { return Err(io::Error::other("invalid tab scope")); }
                Some(tab)
            } else {
                socket.write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").await?;
                return Ok(None);
            };
        let task_id = header("x-macos-computer-use-task").and_then(|value| std::str::from_utf8(value).ok())
            .filter(|value| valid_identity(value)).ok_or_else(|| io::Error::other("invalid task scope"))?;
        if state.endpoint.isolated.as_ref().is_some_and(|owner| owner.task_id != task_id) {
            socket.write_all(b"HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").await?;
            return Ok(None);
        }
        Ok::<_, io::Error>(Some((bytes.clone(), Handshake { task_id: task_id.into(), tab_id })))
    }).await;
    let Ok(Ok(Some((bytes, scope)))) = handshake else {
        return;
    };
    let stream = PrefixedStream {
        prefix: std::io::Cursor::new(bytes),
        socket,
    };
    let upgraded = tokio::time::timeout(
        Duration::from_secs(5),
        accept_async_with_config(stream, Some(websocket_config())),
    )
    .await;
    let Ok(Ok(mut socket)) = upgraded else { return };
    let client_id = uuid::Uuid::new_v4().to_string();
    let (outgoing, mut incoming) = mpsc::channel(4);
    let stopped = state.stopped.child_token();
    {
        let mut clients = state.clients.lock().expect("browser clients lock");
        if clients.len() >= MAX_CLIENTS {
            return;
        }
        clients.insert(
            client_id.clone(),
            ClientSlot {
                outgoing,
                pending: HashSet::new(),
                stopped: stopped.clone(),
            },
        );
    }
    state
        .telemetry
        .event(Level::Debug, "browser_client_open", None)
        .flag("tab_scoped", scope.tab_id.is_some())
        .emit();
    let mut scope_packet = json!({"type":"scope","clientId":client_id,"taskId":scope.task_id});
    if let Some(tab_id) = scope.tab_id {
        scope_packet["tabId"] = json!(tab_id);
    }
    if state.native.try_send(scope_packet).is_ok() {
        loop {
            tokio::select! {
                biased;
                _ = stopped.cancelled() => break,
                message = incoming.recv() => {
                    let Some(message) = message else { break };
                    if !matches!(tokio::time::timeout(Duration::from_secs(5), socket.send(Message::Text(message.to_string().into()))).await, Ok(Ok(()))) { break; }
                }
                message = socket.next() => match message {
                    Some(Ok(Message::Text(text))) => {
                        if !receive_client(&state, &client_id, &scope, &text) { break; }
                    }
                    Some(Ok(Message::Ping(_) | Message::Pong(_))) => {
                        if !matches!(tokio::time::timeout(Duration::from_secs(1), socket.flush()).await, Ok(Ok(()))) { break; }
                    }
                    _ => break,
                }
            }
        }
    }
    state
        .clients
        .lock()
        .expect("browser clients lock")
        .remove(&client_id);
    // If native stdout is blocked, exiting the host is safer than leaving a stale attachment.
    if state
        .native
        .try_send(json!({"type":"disconnect","clientId":client_id}))
        .is_err()
    {
        state.stopped.cancel();
    }
    let _ = tokio::time::timeout(Duration::from_secs(1), socket.close(None)).await;
    state
        .telemetry
        .event(Level::Debug, "browser_client_closed", None)
        .emit();
}

fn receive_client(state: &State, client_id: &str, scope: &Handshake, text: &str) -> bool {
    // Bound allocation before parsing; the migration transport has no large-content operation.
    if text.len() > crate::MAX_METADATA_PARAMS + 4096 {
        return false;
    }
    let Ok(packet) = serde_json::from_str::<Value>(text) else {
        return false;
    };
    let Some(id) = packet["id"]
        .as_u64()
        .filter(|id| *id > 0 && *id < (1_u64 << 53))
    else {
        return false;
    };
    let Ok(request) = serde_json::from_value::<BrowserRequest>(packet.clone()) else {
        return false;
    };
    let mut clients = state.clients.lock().expect("browser clients lock");
    let Some(client) = clients.get_mut(client_id) else {
        return false;
    };
    if client.pending.len() >= MAX_PENDING_REQUESTS || client.pending.contains(&id) {
        return false;
    }
    let invalid_scope = request
        .params
        .get("tabId")
        .is_some_and(|tab| tab.as_i64() != scope.tab_id)
        || (matches!(
            request.method.as_str(),
            "Target.attachToTarget" | "Target.detachFromTarget"
        ) && scope.tab_id.is_none());
    if let Err(error) = validate_request(&request).and_then(|()| {
        if invalid_scope {
            Err(crate::BrowserError::Scope(
                "tab outside selected scope".into(),
            ))
        } else {
            Ok(())
        }
    }) {
        let code = if matches!(error, crate::BrowserError::Unsupported) {
            -32601
        } else {
            -32602
        };
        let label = if code == -32601 {
            "unsupported_api"
        } else {
            "browser_scope_denied"
        };
        state
            .telemetry
            .event(Level::Debug, "browser_dispatch_refused", None)
            .signed("code", code)
            .emit();
        return client
            .outgoing
            .try_send(json!({"id":id,"error":{"code":code,"message":label}}))
            .is_ok();
    }
    client.pending.insert(id);
    // Only whitelisted fields are forwarded. Task/client/tab identity in packet data is ignored.
    let native = json!({"type":"cdp","clientId":client_id,"message":{
        "id":id,"method":request.method,"params":request.params}});
    state.native.try_send(native).is_ok()
}
