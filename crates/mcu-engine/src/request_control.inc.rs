#[derive(Clone, Debug)]
pub struct RequestControl {
    cancelled: Arc<AtomicBool>,
    deadline: Option<Instant>,
    session_id: Arc<str>,
    input_wait: Duration,
}

impl RequestControl {
    pub fn unbounded() -> Self {
        Self {
            cancelled: Arc::new(AtomicBool::new(false)),
            deadline: None,
            session_id: Arc::from("embedded"),
            input_wait: Duration::ZERO,
        }
    }

    pub fn for_session(session_id: impl Into<String>) -> Self {
        Self {
            cancelled: Arc::new(AtomicBool::new(false)),
            deadline: None,
            session_id: Arc::from(session_id.into()),
            input_wait: Duration::ZERO,
        }
    }

    pub fn with_timeout(timeout: Duration) -> Self {
        Self {
            cancelled: Arc::new(AtomicBool::new(false)),
            deadline: Some(Instant::now() + timeout),
            session_id: Arc::from("embedded"),
            input_wait: Duration::ZERO,
        }
    }

    pub fn with_timeout_for_session(timeout: Duration, session_id: impl Into<String>) -> Self {
        Self {
            cancelled: Arc::new(AtomicBool::new(false)),
            deadline: Some(Instant::now() + timeout),
            session_id: Arc::from(session_id.into()),
            input_wait: Duration::ZERO,
        }
    }

    pub fn session_id(&self) -> &str {
        &self.session_id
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
