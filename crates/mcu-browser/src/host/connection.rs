//! Authentication, scoped WebSocket lifetime, and disconnect cleanup.
use super::*;

enum Admission {
    Upgrade(Vec<u8>, Handshake),
    Cleanup(mcu_engine::SessionResourceRecovery),
}

pub(super) async fn serve(mut socket: TcpStream, state: Arc<State>) {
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
                "protocolVersion":state.endpoint.protocol_version,"transportOnly":!state.endpoint.policy_ready,"policyReady":state.endpoint.policy_ready}).to_string();
            socket.write_all(format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nCache-Control: no-store\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).as_bytes()).await?;
            return Ok(None);
        }
        if request.path == Some("/resource-cleanup") && header("upgrade").is_none() {
            let recovery = resource::decode(header("x-macos-computer-use-resource")
                .ok_or_else(|| io::Error::other("resource required"))?)
                .map_err(|_| io::Error::other("invalid resource"))?;
            return Ok(Some(Admission::Cleanup(recovery)));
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
        let content = match header("x-macos-computer-use-content") {
            None => false, Some(b"1") if state.endpoint.policy_ready && state.policy.is_some() => true,
            _ => return Err(io::Error::other("content policy unavailable")),
        };
        let operator_session = if content {
            header("x-macos-computer-use-session").and_then(|value|std::str::from_utf8(value).ok())
                .filter(|value|valid_identity(value)).ok_or_else(||io::Error::other("operator session required"))?
        } else { task_id };
        let authority_identity=if content {
            let requested=header("x-macos-computer-use-engine").and_then(|value|std::str::from_utf8(value).ok()).ok_or_else(||io::Error::other("engine identity required"))?;
            if state.policy.as_ref().and_then(|policy|policy.identity()).as_deref()!=Some(requested){return Err(io::Error::other("engine identity mismatch"));}
            requested.to_owned()
        }else{String::new()};
        let resource = if content {
            Some(resource::decode(header("x-macos-computer-use-resource")
                .ok_or_else(|| io::Error::other("resource required"))?)
                .map_err(|_| io::Error::other("invalid resource"))?)
        } else { None };
        Ok::<_, io::Error>(Some(Admission::Upgrade(bytes.clone(), Handshake { task_id: task_id.into(), tab_id, content, operator_session:operator_session.into(),authority_identity,resource })))
    }).await;
    let Ok(Ok(Some(admission))) = handshake else {
        return;
    };
    let (bytes, scope, lease) = match admission {
        Admission::Cleanup(recovery) => {
            let result = async {
                let lease = resource::register(&state, recovery, None, None)
                    .await
                    .map_err(|_| io::Error::other("resource unavailable"))?;
                resource::start(&state, &lease);
                if resource::wait(&lease).await {
                    Ok(())
                } else {
                    Err(io::Error::other("cleanup unconfirmed"))
                }
            };
            let done = matches!(
                tokio::time::timeout(Duration::from_secs(20), result).await,
                Ok(Ok(()))
            );
            let reply = if done {
                b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".as_slice()
            } else {
                b"HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".as_slice()
            };
            let _ = socket.write_all(reply).await;
            return;
        }
        Admission::Upgrade(bytes, scope) => {
            let lease = if let Some(recovery) = scope.resource.clone() {
                let admitted = async {
                    let lease = resource::register(
                        &state,
                        recovery,
                        Some(&scope.task_id),
                        Some(&scope.operator_session),
                    )
                    .await?;
                    resource::admit(&state, &lease).await?;
                    Ok::<_, crate::BrowserError>(lease)
                }
                .await;
                match admitted {
                    Ok(lease) => Some(lease),
                    Err(_) => {
                        let _ = socket.write_all(b"HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").await;
                        return;
                    }
                }
            } else {
                None
            };
            (bytes, scope, lease)
        }
    };
    let stream = PrefixedStream {
        prefix: std::io::Cursor::new(bytes),
        socket,
    };
    let upgraded = tokio::time::timeout(
        Duration::from_secs(5),
        accept_async_with_config(
            stream,
            Some(
                websocket_config()
                    .max_message_size(Some(MAX_CLIENT_PACKET))
                    .max_frame_size(Some(MAX_CLIENT_PACKET))
                    .max_write_buffer_size(if scope.content {
                        MAX_CONTENT_PACKET + 256 * 1024
                    } else {
                        MAX_ROUTED_PACKET + 256 * 1024
                    }),
            ),
        ),
    )
    .await;
    let Ok(Ok(mut socket)) = upgraded else { return };
    let client_id = uuid::Uuid::new_v4().to_string();
    let (outgoing, mut incoming) = mpsc::channel::<Outgoing>(4);
    let stopped = state.stopped.child_token();
    {
        let mut clients = state.clients.lock().expect("browser clients lock");
        if clients.len() >= MAX_CLIENTS
            || lease.as_ref().is_some_and(|value| resource::closing(value))
        {
            return;
        }
        clients.insert(
            client_id.clone(),
            ClientSlot {
                outgoing,
                pending: HashSet::new(),
                stopped: stopped.clone(),
                content: scope.content,
                task_id: scope.task_id.clone(),
                operator_session: scope.operator_session.clone(),
                authority_identity: scope.authority_identity.clone(),
                resource_id: lease.as_ref().map(|value| resource::id(value)),
            },
        );
    }
    state
        .telemetry
        .event(Level::Debug, "browser_client_open", None)
        .flag("tab_scoped", scope.tab_id.is_some())
        .emit();
    state.policy_changed.notify_one();
    let mut scope_packet = json!({"type":"scope","clientId":client_id,"taskId":scope.task_id});
    if let Some(tab_id) = scope.tab_id {
        scope_packet["tabId"] = json!(tab_id);
    }
    if let Some(lease) = &lease {
        scope_packet["resource"] = resource::scope(lease);
    }
    let close_reason = if state.native.try_send(scope_packet).is_ok() {
        loop {
            tokio::select! {
                biased;
                _ = stopped.cancelled() => break "stopped",
                message = incoming.recv() => {
                    let Some(message) = message else { break "outgoing_closed" };
                    if !matches!(tokio::time::timeout(Duration::from_secs(5), socket.send(Message::Text(message.text.into()))).await, Ok(Ok(()))) { break "outgoing_failed"; }
                }
                message = socket.next() => match message {
                    Some(Ok(Message::Text(text))) => {
                        if !receive_client(&state, &client_id, &scope, &text) { break "request_rejected"; }
                    }
                    Some(Ok(Message::Ping(_) | Message::Pong(_))) => {
                        if !matches!(tokio::time::timeout(Duration::from_secs(1), socket.flush()).await, Ok(Ok(()))) { break "flush_failed"; }
                    }
                    Some(Err(_)) => break "socket_error",
                    _ => break "peer_closed",
                }
            }
        }
    } else {
        "scope_queue_failed"
    };
    let last_task_client = {
        let mut clients = state.clients.lock().expect("browser clients lock");
        clients.remove(&client_id);
        scope.content
            && lease.is_none()
            && !clients
                .values()
                .any(|client| client.content && client.task_id == scope.task_id)
    };
    if last_task_client
        && state
            .native
            .try_send(json!({"type":"task_end","taskId":scope.task_id}))
            .is_err()
    {
        state.stopped.cancel();
    }
    state.policy_changed.notify_one();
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
        .label(
            "reason",
            mcu_telemetry::SafeLabel::from_static(close_reason),
        )
        .emit();
}
