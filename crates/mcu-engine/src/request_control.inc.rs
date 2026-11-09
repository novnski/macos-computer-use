#[derive(Clone)]
struct CleanupListener(Arc<dyn Fn(&str) + Send + Sync>);
impl std::fmt::Debug for CleanupListener {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("CleanupListener")
    }
}
#[derive(Clone)]
struct BatchProgressListener(Arc<dyn Fn(BatchProgress) + Send + Sync>);
impl std::fmt::Debug for BatchProgressListener {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("BatchProgressListener")
    }
}
#[derive(Clone, Debug)]
pub struct RequestControl {
    cancelled: Arc<AtomicBool>,
    deadline: Option<Instant>,
    session_id: Arc<str>,
    input_wait: Duration,
    received_at: Option<Instant>,
    activity_client: Option<Arc<str>>,
    activity_summary: Option<Arc<str>>,
    peer_owner: Option<ProcessOwnerIdentity>,
    cleanup_listener: Option<CleanupListener>,
    batch_progress: Option<BatchProgressListener>,
    artifact_policy: Option<Arc<str>>,
}

impl RequestControl {
    pub fn unbounded() -> Self {
        Self {
            cancelled: Arc::new(AtomicBool::new(false)),
            deadline: None,
            session_id: Arc::from("embedded"),
            input_wait: Duration::ZERO,
            received_at: None,
            activity_client: None,
            activity_summary: None,
            peer_owner: None,
            cleanup_listener: None,
            batch_progress: None,
            artifact_policy: None,
        }
    }

    pub fn for_session(session_id: impl Into<String>) -> Self {
        Self {
            cancelled: Arc::new(AtomicBool::new(false)),
            deadline: None,
            session_id: Arc::from(session_id.into()),
            input_wait: Duration::ZERO,
            received_at: None,
            activity_client: None,
            activity_summary: None,
            peer_owner: None,
            cleanup_listener: None,
            batch_progress: None,
            artifact_policy: None,
        }
    }

    pub fn with_timeout(timeout: Duration) -> Self {
        Self {
            cancelled: Arc::new(AtomicBool::new(false)),
            deadline: Some(Instant::now() + timeout),
            session_id: Arc::from("embedded"),
            input_wait: Duration::ZERO,
            received_at: None,
            activity_client: None,
            activity_summary: None,
            peer_owner: None,
            cleanup_listener: None,
            batch_progress: None,
            artifact_policy: None,
        }
    }

    pub fn with_timeout_for_session(timeout: Duration, session_id: impl Into<String>) -> Self {
        Self {
            cancelled: Arc::new(AtomicBool::new(false)),
            deadline: Some(Instant::now() + timeout),
            session_id: Arc::from(session_id.into()),
            input_wait: Duration::ZERO,
            received_at: None,
            activity_client: None,
            activity_summary: None,
            peer_owner: None,
            cleanup_listener: None,
            batch_progress: None,
            artifact_policy: None,
        }
    }

    pub(crate) fn with_artifact_policy(mut self, revision: String) -> Self {
        self.artifact_policy = Some(revision.into());
        self
    }
    pub(crate) fn artifact_policy(&self) -> Option<&str> { self.artifact_policy.as_deref() }
    pub(crate) fn artifact_output(&self) -> bool { self.artifact_policy.is_some() }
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
    pub fn notify_cleanup_changed(&self) {
        if let Some(listener) = &self.cleanup_listener {
            (listener.0)(self.session_id());
        }
    }
    /// Subscribe to this request's content-free step entries. The callback must not block.
    pub fn with_batch_progress(mut self, listener: Arc<dyn Fn(BatchProgress) + Send + Sync>) -> Self {
        self.batch_progress = Some(BatchProgressListener(listener));
        self
    }
    pub(crate) fn has_batch_progress(&self) -> bool {
        self.batch_progress.is_some()
    }
    pub(crate) fn deliver_batch_progress(&self, progress: BatchProgress) {
        if progress.valid() && !self.cancelled.load(Ordering::Acquire)
            && !self.remaining().is_some_and(|remaining| remaining.is_zero())
            && let Some(listener) = &self.batch_progress
        {
            // Diagnostics must not be able to unwind an in-flight native action.
            let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| (listener.0)(progress)));
        }
    }
    pub(crate) fn report_batch_step(&self, index: usize, total: usize, kind: &str) {
        if let (Ok(index), Ok(total), Some(kind)) = (
            u8::try_from(index), u8::try_from(total), BatchStepKind::from_name(kind),
        ) {
            self.deliver_batch_progress(BatchProgress { index, total, kind });
        }
    }
    /// Background ownership keeps the same session and teardown notification while
    /// acquiring its own cancellation lifetime and no caller deadline.
    pub fn detached_for_session(&self) -> Self {
        let mut control = self.clone();
        control.cancelled = Arc::new(AtomicBool::new(false));
        control.deadline = None;
        control.input_wait = Duration::ZERO;
        control.received_at = None;
        control.batch_progress = None;
        control
    }
    pub(crate) fn with_peer_owner(mut self, owner: ProcessOwnerIdentity) -> Self {
        self.peer_owner = Some(owner);
        self
    }
    pub(crate) fn owner_identity(&self) -> Result<ProcessOwnerIdentity, EngineError> {
        self.peer_owner
            .clone()
            .map(Ok)
            .unwrap_or_else(|| process_owner_identity(std::process::id() as i32))
    }
    pub(crate) fn with_cleanup_listener(
        mut self,
        listener: Arc<dyn Fn(&str) + Send + Sync>,
    ) -> Self {
        self.cleanup_listener = Some(CleanupListener(listener));
        self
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

    /// Claim the first cancellation of this control. All clones share this monotonic atomic.
    /// Callers can attach a cause only when no earlier generic cancellation has occurred.
    pub(crate) fn cancel_if_live(&self) -> bool {
        self.cancelled
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .is_ok()
    }
    pub fn remaining(&self) -> Option<Duration> {
        self.deadline
            .map(|deadline| deadline.saturating_duration_since(Instant::now()))
    }

    /// Cancellation and deadline only: safe under a store lock, with no native focus I/O.
    fn check_live_before_dispatch(&self) -> Result<(), EngineError> {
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

    fn check_before_dispatch(&self) -> Result<(), EngineError> {
        self.check_live_before_dispatch()?;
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
