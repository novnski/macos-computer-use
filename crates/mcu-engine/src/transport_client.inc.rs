impl EngineSocketClient {
    /// Opt in only for a caller that can resolve descriptors. Legacy worker adapters stay inline.
    pub fn enable_capture_artifact_output(&self) {
        self.owner.capture_artifact_output.store(true, Ordering::Release);
    }
    /// The app-owned engine socket this client connects to.
    pub fn socket_path(&self) -> &std::path::Path {
        &self.path
    }

    /// True only when a fresh connection proves nothing serves this socket any more: the path
    /// is gone or refuses connections. Any accepting listener, even another engine, is not gone.
    pub fn engine_gone(&self) -> bool {
        matches!(
            std::os::unix::net::UnixStream::connect(&self.path).map_err(|error| error.kind()),
            Err(std::io::ErrorKind::NotFound | std::io::ErrorKind::ConnectionRefused)
        )
    }

    pub fn new(path: impl Into<PathBuf>) -> Self {
        Self {
            path: path.into(),
            timeout: Duration::from_secs(65),
            max_frame_bytes: DEFAULT_ENGINE_FRAME_BYTES,
            owner: Default::default(),
        }
    }

    pub fn with_limits(
        path: impl Into<PathBuf>,
        timeout: Duration,
        max_frame_bytes: usize,
    ) -> Self {
        Self {
            path: path.into(),
            timeout,
            max_frame_bytes: max_frame_bytes.max(256),
            owner: Default::default(),
        }
    }

    /// Retain the verified endpoint and frame bound while selecting a method's request budget.
    pub fn with_request_timeout(&self, timeout: Duration) -> Self {
        Self {
            path: self.path.clone(),
            timeout,
            max_frame_bytes: self.max_frame_bytes,
            owner: self.owner.clone(),
        }
    }

    /// Require a host that enforces the owner on the receiving side before creating a session.
    /// Bind all clones of this client once. Later Health calls never replace this identity.
    pub fn bind_reported_owner(&self) -> Result<(i32, u64), EngineError> {
        let health = self.handle_call(
            Uuid::new_v4(),
            EngineRequest::Health,
            TraceContext::root(),
            RequestControl::with_timeout(Duration::from_secs(2)),
            true,
        )?;
        let EngineResponse::Health(health) = health else {
            return Err(EngineError::Transport(
                "mismatched engine health reply".into(),
            ));
        };
        let owner = EngineOwner::from_health(&health)
            .ok_or_else(|| EngineError::Transport("invalid engine health owner".into()))?;
        self.owner
            .expected
            .set(owner)
            .map_err(|_| EngineError::Transport("engine session owner is already bound".into()))?;
        Ok((owner.pid, owner.process_start))
    }

    pub fn mark_owner_lost(&self) {
        self.owner.lost.store(true, Ordering::Release);
    }

    pub fn owner_lost(&self) -> bool {
        self.owner.lost.load(Ordering::Acquire)
    }

    // A socket error can precede delivery of the process exit event. Recheck the original
    // PID and start time, including the zombie case. A failed query alone does not prove loss.
    fn refresh_owner_loss(&self) -> bool {
        if !self.owner_lost()
            && let Some(expected) = self.owner.expected.get()
        {
            let gone = match crate::process_owner_identity(expected.pid) {
                Ok(current) => {
                    current
                        .start_seconds
                        .saturating_mul(1_000_000)
                        .saturating_add(current.start_microseconds)
                        != expected.process_start
                }
                Err(error) => error.code() == "session_owner_exited",
            };
            if gone {
                self.mark_owner_lost();
            }
        }
        self.owner_lost()
    }

    fn owner_lost_before_dispatch() -> EngineError {
        EngineError::Remote {
            code: "engine_transport_failed".into(),
            message: "this engine session has ended; request was not dispatched; start a new session and do not replay"
                .into(),
            outcome: Outcome::Refused,
        }
    }

    fn connect_bound(&self) -> Result<UnixStream, EngineError> {
        if self.refresh_owner_loss() {
            return Err(Self::owner_lost_before_dispatch());
        }
        UnixStream::connect(&self.path).map_err(|error| {
            if self.refresh_owner_loss() {
                Self::owner_lost_before_dispatch()
            } else {
                EngineError::Transport(error.to_string())
            }
        })
    }

    pub fn handle_with_id(
        &self,
        id: Uuid,
        request: EngineRequest,
        trace: TraceContext,
        control: RequestControl,
    ) -> Result<EngineResponse, EngineError> {
        self.handle_call(id, request, trace, control, false)
    }

    fn handle_call(
        &self,
        id: Uuid,
        request: EngineRequest,
        trace: TraceContext,
        control: RequestControl,
        require_owner_binding: bool,
    ) -> Result<EngineResponse, EngineError> {
        control.check_before_dispatch()?;
        let admitted = monotonic_nanos().ok_or_else(|| {
            EngineError::Transport("monotonic engine deadline unavailable".to_string())
        })?;
        let request_timeout = control
            .remaining()
            .unwrap_or(self.timeout)
            .min(self.timeout);
        if request_timeout.is_zero() {
            return Err(EngineError::TimeoutBeforeDispatch);
        }
        let io_timeout = request_timeout.saturating_add(Duration::from_secs(2));
        let io_deadline = std::time::Instant::now()
            .checked_add(io_timeout)
            .ok_or_else(|| EngineError::Transport("invalid engine deadline".into()))?;
        let progress_total = if control.has_batch_progress() {
            match &request {
                EngineRequest::NativeBatch(args) => args["steps"]
                    .as_array()
                    .map(Vec::len)
                    .filter(|total| (1..=50).contains(total)),
                _ => None,
            }
        } else {
            None
        };
        let wants_progress = progress_total.is_some();
        let mut stream = self.connect_bound()?;
        stream
            .set_read_timeout(Some(io_timeout))
            .and_then(|()| stream.set_write_timeout(Some(io_timeout)))
            .map_err(|error| EngineError::Transport(error.to_string()))?;
        let _cancel_watch = if matches!(
            &request,
            EngineRequest::Wait(_)
                | EngineRequest::ApplicationInventory { .. }
                | EngineRequest::Batch(_)
                | EngineRequest::NativeBatch(_)
                | EngineRequest::Workflow(_)
                | EngineRequest::MenuInvoke(_)
                | EngineRequest::SystemAction(_)
                | EngineRequest::Structured(_)
                | EngineRequest::SecondaryAction(_)
                | EngineRequest::ScrollTo(_)
                | EngineRequest::ContextMenu(_)
        ) {
            Some(ClientCancellationWatch::start(&stream, &control)?)
        } else {
            None
        };
        control.check_before_dispatch()?;
        let delivery = match &request {
            EngineRequest::Batch(_) | EngineRequest::Workflow(_) => Some("workflow"),
            EngineRequest::NativeBatch(_) => Some("native batch"),
            EngineRequest::MenuInvoke(_) => Some("menu command"),
            EngineRequest::SystemAction(_) => Some("system action"),
            EngineRequest::SecondaryAction(_)
            | EngineRequest::ScrollTo(_)
            | EngineRequest::ContextMenu(_) => Some("native AX action"),
            EngineRequest::Structured(options)
                if matches!(options.action.as_str(), "script_run" | "shortcut_run") =>
            {
                Some("structured action")
            }
            _ => None,
        };
        let menu_invoke = matches!(&request, EngineRequest::MenuInvoke(_));
        let system_action = matches!(&request, EngineRequest::SystemAction(_));
        // Once the frame starts leaving this process, transport failure cannot prove that
        // a mutation sent no input. Connect and preflight failures above remain distinct.
        let sent_error = |message: String| {
            if self.refresh_owner_loss() {
                EngineError::Remote {
                    code: "engine_transport_failed".into(),
                    message: format!(
                        "{message}; the engine session has ended and delivery is unknown; observe before deciding what to do and do not replay"
                    ),
                    outcome: Outcome::Unknown,
                }
            } else if let Some(delivery) = delivery {
                EngineError::Remote {
                    code: "engine_transport_failed".to_string(),
                    message: format!(
                        "{message}; {delivery} delivery is unknown; observe before deciding what to do and do not replay"
                    ),
                    outcome: Outcome::Unknown,
                }
            } else {
                EngineError::Transport(message)
            }
        };
        write_json_line(
            &mut stream,
            &EngineMessage::Call {
                id,
                trace: Box::new(trace),
                timeout_ms: request_timeout.as_millis().min(u128::from(u64::MAX)) as u64,
                deadline_monotonic_ns:
                    Some(
                        admitted.saturating_add(
                            request_timeout.as_nanos().min(u128::from(u64::MAX)) as u64,
                        ),
                    ),
                session_id: EngineTarget::new(
                    control.session_id().to_string(),
                    self.owner.expected.get().copied(),
                ),
                input_wait_ms: control.input_wait().as_millis() as u64,
                activity_client: control.activity_client().map(str::to_owned),
                activity_summary: control.activity_summary().map(str::to_owned),
                progress: wants_progress,
                capture_artifact_v1: self.owner.capture_artifact_output.load(Ordering::Acquire) && self.owner.capture_artifacts.get().copied().unwrap_or(false),
                request: Box::new(request),
            },
        )
        .map_err(|error| sent_error(error.to_string()))?;
        stream
            .flush()
            .map_err(|error| sent_error(error.to_string()))?;
        let frame = if wants_progress {
            let mut reader = std::io::BufReader::new(&mut stream);
            let mut previous: Option<u8> = None;
            loop {
                let frame = read_progress_frame(&mut reader, self.max_frame_bytes, io_deadline)
                    .map_err(|error| sent_error(error.to_string()))?;
                let value: serde_json::Value = serde_json::from_slice(&frame)
                    .map_err(|error| sent_error(error.to_string()))?;
                if value.get("progress").is_some() {
                    let event: EngineProgressFrame = serde_json::from_value(value)
                        .map_err(|_| sent_error("invalid engine progress frame".into()))?;
                    if event.id != id
                        || !event.progress.valid()
                        || Some(usize::from(event.progress.total)) != progress_total
                        || previous.is_some_and(|index| event.progress.index <= index)
                    {
                        return Err(sent_error("engine progress correlation invalid".into()));
                    }
                    previous = Some(event.progress.index);
                    control.deliver_batch_progress(event.progress);
                } else {
                    break frame;
                }
            }
        } else {
            read_frame(&mut stream, self.max_frame_bytes)
                .map_err(|error| sent_error(error.to_string()))?
        };
        let reply: EngineReply =
            serde_json::from_slice(&frame).map_err(|error| sent_error(error.to_string()))?;
        if reply.id != id {
            return Err(sent_error(
                "engine reply correlation id did not match".to_string(),
            ));
        }
        if require_owner_binding && !reply.owner_binding {
            return Err(EngineError::Transport(
                "engine does not advertise session owner binding".into(),
            ));
        }
        match (reply.ok, reply.data, reply.error) {
            (true, Some(data), None) => {
                if let EngineResponse::Health(health) = &data { let _ = self.owner.capture_artifacts.set(health.capture_artifact_v1); }
                if (menu_invoke && !matches!(&data, EngineResponse::MenuInvoke(_)))
                    || (system_action && !matches!(&data, EngineResponse::SystemAction(_)))
                {
                    return Err(sent_error(
                        "engine response kind did not match request".into(),
                    ));
                }
                Ok(data)
            }
            (false, None, Some(error))
                if self.owner.expected.get().is_some() && error.code == ENGINE_OWNER_MISMATCH =>
            {
                self.mark_owner_lost();
                Err(Self::owner_lost_before_dispatch())
            }
            (false, None, Some(error))
                if delivery.is_some() && error.code == "engine_reply_too_large" =>
            {
                Err(sent_error(error.message))
            }
            (false, None, Some(error)) if error.details.is_some() => Err(EngineError::Structured {
                code: error.code,
                message: error.message,
                details: error.details.unwrap_or_default(),
            }),
            (false, None, Some(error)) => Err(EngineError::Remote {
                code: error.code,
                message: error.message,
                outcome: error.outcome,
            }),
            _ => Err(sent_error(
                "engine reply envelope was inconsistent".to_string(),
            )),
        }
    }

    pub fn cancel(&self, id: Uuid) -> Result<(), EngineError> {
        let mut stream = self.connect_bound()?;
        stream
            .set_write_timeout(Some(Duration::from_secs(2)))
            .map_err(|error| EngineError::Transport(error.to_string()))?;
        write_json_line(
            &mut stream,
            &EngineMessage::Cancel {
                id: EngineTarget::new(id, self.owner.expected.get().copied()),
            },
        )
        .map_err(protocol_error)?;
        stream
            .flush()
            .map_err(|error| EngineError::Transport(error.to_string()))
    }
}

impl EngineService for EngineSocketClient {
    fn handle_controlled(
        &self,
        request: EngineRequest,
        trace: TraceContext,
        control: RequestControl,
    ) -> Result<EngineResponse, EngineError> {
        self.handle_with_id(Uuid::new_v4(), request, trace, control)
    }
}
