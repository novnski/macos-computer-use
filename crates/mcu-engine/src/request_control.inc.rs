#[derive(Clone, Debug)]
pub struct RequestControl {
    cancelled: Arc<AtomicBool>,
    deadline: Option<Instant>,
    session_id: Arc<str>,
    input_wait: Duration,
    activity_client: Option<Arc<str>>,
    activity_summary: Option<Arc<str>>,
    received_at: Option<Instant>,
}

impl RequestControl {
    pub fn unbounded() -> Self {
        Self {
            cancelled: Arc::new(AtomicBool::new(false)),
            deadline: None,
            session_id: Arc::from("embedded"),
            input_wait: Duration::ZERO,
            activity_client: None,
            activity_summary: None,
            received_at: None,
        }
    }

    pub fn for_session(session_id: impl Into<String>) -> Self {
        Self {
            cancelled: Arc::new(AtomicBool::new(false)),
            deadline: None,
            session_id: Arc::from(session_id.into()),
            input_wait: Duration::ZERO,
            activity_client: None,
            activity_summary: None,
            received_at: None,
        }
    }

    pub fn with_timeout(timeout: Duration) -> Self {
        Self {
            cancelled: Arc::new(AtomicBool::new(false)),
            deadline: Some(Instant::now() + timeout),
            session_id: Arc::from("embedded"),
            input_wait: Duration::ZERO,
            activity_client: None,
            activity_summary: None,
            received_at: None,
        }
    }

    pub fn with_timeout_for_session(timeout: Duration, session_id: impl Into<String>) -> Self {
        Self {
            cancelled: Arc::new(AtomicBool::new(false)),
            deadline: Some(Instant::now() + timeout),
            session_id: Arc::from(session_id.into()),
            input_wait: Duration::ZERO,
            activity_client: None,
            activity_summary: None,
            received_at: None,
        }
    }

    pub fn session_id(&self) -> &str {
        &self.session_id
    }

    /// Caller-provided presentation text; never an authorization claim. No input or errors are inferred.
    pub fn with_activity(mut self, client: Option<&str>, summary: Option<&str>) -> Self {
        fn clean(text: Option<&str>, limit: usize) -> Option<Arc<str>> {
            text.map(|s| {
                s.chars()
                    .map(|c| if c.is_control() { ' ' } else { c })
                    .take(limit)
                    .collect::<String>()
            })
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty())
            .map(Arc::from)
        }
        self.activity_client = clean(client, 80);
        self.activity_summary = clean(summary, 200);
        self
    }
    pub fn activity_client(&self) -> Option<&str> {
        self.activity_client.as_deref()
    }
    pub fn activity_summary(&self) -> Option<&str> {
        self.activity_summary.as_deref()
    }

    pub fn with_client_name(self, client: Option<&str>) -> Self {
        let summary = self.activity_summary().map(str::to_owned);
        self.with_activity(client, summary.as_deref())
    }
    fn with_received_at(mut self, received: Instant) -> Self {
        self.received_at = Some(received);
        self
    }
    /// Opt-in bounded contention waiting; existing callers keep immediate refusal.
    pub fn with_input_wait(mut self, timeout: Duration) -> Self {
        self.input_wait = timeout.min(Duration::from_secs(5));
        self
    }

    pub fn input_wait(&self) -> Duration {
        self.input_wait
    }

    pub fn cancel(&self) {
        self.cancelled.store(true, Ordering::Release);
    }

    pub fn remaining(&self) -> Option<Duration> {
        self.deadline
            .map(|deadline| deadline.saturating_duration_since(Instant::now()))
    }

    fn check_before_dispatch(&self) -> Result<(), EngineError> {
        if self.cancelled.load(Ordering::Acquire) {
            return Err(EngineError::CancelledBeforeDispatch);
        }
        if self
            .remaining()
            .is_some_and(|remaining| remaining.is_zero())
        {
            return Err(EngineError::TimeoutBeforeDispatch);
        }
        action_contract::frontmost_checkpoint(false)?;
        Ok(())
    }

    fn check_after_dispatch(&self) -> Result<(), EngineError> {
        if self.cancelled.load(Ordering::Acquire) {
            return Err(EngineError::CancelledAfterDispatch);
        }
        if self
            .remaining()
            .is_some_and(|remaining| remaining.is_zero())
        {
            return Err(EngineError::TimeoutAfterDispatch);
        }
        action_contract::frontmost_checkpoint(true)?;
        Ok(())
    }
}
