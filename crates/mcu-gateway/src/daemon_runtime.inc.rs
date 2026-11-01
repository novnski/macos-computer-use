async fn call_inner(
    peer: &Peer<RoleClient>,
    name: String,
    args: serde_json::Map<String, Value>,
    timeout_ms: u64,
    channel: &CallChannel,
    trace: TraceContext,
) -> Result<rmcp::model::CallToolResult, String> {
    let mut params = CallToolRequestParams::new(name).with_arguments(args);
    let mut meta = rmcp::model::RequestMetaObject::new();
    meta.insert(mcu_telemetry::TRACE_META_KEY.to_string(), mcu_telemetry::trace_metadata(&trace));
    params.meta = Some(meta);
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
    session_id: &str,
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
    if config.runtime.identity().map_err(|error| error.to_string())? != config.runtime_identity {
        return Err("gateway runtime identity changed; restart explicitly before opening another session".to_string());
    }
    let mut command = config.runtime.command(session_id);
    command
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::inherit())
        .kill_on_drop(true);
    let mut child = command.spawn().map_err(|error| error.to_string())?;
    let pid = child
        .id()
        .ok_or_else(|| "session server started without a process id".to_string())?;
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| "session server stdout was not piped".to_string())?;
    let stdin = child
        .stdin
        .take()
        .ok_or_else(|| "session server stdin was not piped".to_string())?;
    let service = handler
        .serve((stdout, stdin))
        .await
        .map_err(|error| error.to_string())?;
    let peer = service.peer().clone();
    Ok((service, peer, child, pid, current))
}

async fn load_catalog(config: &Config, telemetry: &Telemetry) -> Result<Vec<Tool>, String> {
    if config.runtime.name() == "legacy" {
        telemetry
            .event(Level::Warn, "compatibility_fallback", None)
            .label("component", SafeLabel::from_static("legacy_server_catalog"))
            .emit();
    }
    let catalog_session = Uuid::new_v4().to_string();
    let (mut service, peer, mut child, _, _) =
        create_inner_client(config, "macos-computer-use-gateway".to_string(), &catalog_session).await?;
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
    let envelope = serde_json::from_str::<RuntimePacket>(&first)?;
    if !matches!(&envelope.packet, Packet::Status { .. } | Packet::Stop { .. })
        && envelope.runtime_identity.as_deref() != Some(state.config.runtime_identity.as_str())
    {
        framed.send(serde_json::to_string(&DaemonMessage::failure(GatewayError::RuntimeMismatch.to_string()))?)
            .await.map_err(|error| GatewayError::Frame(error.to_string()))?;
        return Ok(());
    }
    let packet = envelope.packet;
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
