#[derive(Clone, Debug)]
pub struct RequestControl {
    cancelled: Arc<AtomicBool>,
    deadline: Option<Instant>,
    session_id: Arc<str>,
}

impl RequestControl {
    pub fn unbounded() -> Self {
        Self {
            cancelled: Arc::new(AtomicBool::new(false)),
            deadline: None,
            session_id: Arc::from("embedded"),
        }
    }

    pub fn for_session(session_id: impl Into<String>) -> Self {
        Self {
            cancelled: Arc::new(AtomicBool::new(false)),
            deadline: None,
            session_id: Arc::from(session_id.into()),
        }
    }

    pub fn with_timeout(timeout: Duration) -> Self {
        Self {
            cancelled: Arc::new(AtomicBool::new(false)),
            deadline: Some(Instant::now() + timeout),
            session_id: Arc::from("embedded"),
        }
    }

    pub fn with_timeout_for_session(timeout: Duration, session_id: impl Into<String>) -> Self {
        Self {
            cancelled: Arc::new(AtomicBool::new(false)),
            deadline: Some(Instant::now() + timeout),
            session_id: Arc::from(session_id.into()),
        }
    }

    pub fn session_id(&self) -> &str {
        &self.session_id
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
        Ok(())
    }
}
