pub struct MainQueueHeartbeat {
    state: Weak<HealthState>,
}
pub struct MainQueueStall {
    state: Weak<HealthState>,
    duration: Duration,
    completed: std::sync::mpsc::SyncSender<()>,
    _input: crate::action_lock::ActionLock,
    _request: Arc<ActiveRequest>,
}
pub enum MainQueueJob {
    Heartbeat(MainQueueHeartbeat),
    DiagnosticStall(MainQueueStall),
}
impl MainQueueJob {
    pub fn run_on_main(self) -> Result<(), EngineError> {
        if !on_main() {
            return Err(EngineError::InvalidInput(
                "Main queue jobs require the actual app main thread".into(),
            ));
        }
        match self {
            Self::Heartbeat(job) => {
                if let Some(state) = job.state.upgrade() {
                    let mut inner = state
                        .inner
                        .lock()
                        .unwrap_or_else(std::sync::PoisonError::into_inner);
                    inner.heartbeat = Some(Instant::now());
                    inner.heartbeat_pending = false;
                }
            }
            Self::DiagnosticStall(job) => {
                if let Some(state) = job.state.upgrade() {
                    state
                        .inner
                        .lock()
                        .unwrap_or_else(std::sync::PoisonError::into_inner)
                        .heartbeat = Some(Instant::now());
                }
                // Deliberate private fault: this really blocks the app's main queue. Both the
                // actual input permit and request ownership remain alive for the whole sleep.
                job._request
                    .record
                    .main_queue_running
                    .store(true, Ordering::Release);
                std::thread::sleep(job.duration);
                job._request
                    .record
                    .main_queue_running
                    .store(false, Ordering::Release);
                let _ = job.completed.send(());
            }
        }
        Ok(())
    }
}
impl HealthState {
    pub(crate) fn subscribe_jobs(&self) -> mpsc::UnboundedReceiver<()> {
        let (sender, receiver) = mpsc::unbounded();
        let mut inner = self
            .inner
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        inner.listeners.push(sender);
        if !inner.jobs.is_empty() {
            inner.wake_pending = false;
            Self::wake(&mut inner);
        }
        receiver
    }
    pub(crate) fn drain_jobs(&self) -> Vec<MainQueueJob> {
        let mut inner = self
            .inner
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        inner.wake_pending = false;
        inner.jobs.drain(..).collect()
    }
    pub(crate) fn main_ready(self: &Arc<Self>) -> Result<(), EngineError> {
        if !on_main() {
            return Err(EngineError::InvalidInput(
                "Main queue readiness must be acknowledged by the app main thread".into(),
            ));
        }
        {
            let mut inner = self
                .inner
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            inner.ready = true;
            inner.heartbeat = Some(Instant::now());
        }
        *APP_HEALTH
            .get_or_init(|| Mutex::new(Weak::new()))
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = Arc::downgrade(self);
        self.ensure_watchdog();
        Ok(())
    }
    pub(crate) fn stall(
        self: &Arc<Self>,
        duration_ms: u64,
        control: &RequestControl,
    ) -> Result<DiagnosticReply, EngineError> {
        if duration_ms > 120_000 {
            return Err(EngineError::InvalidInput(
                "Diagnostic stall duration must be at most 120000ms".into(),
            ));
        }
        if !self
            .inner
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .ready
        {
            return Err(EngineError::Remote {
                code: "main_queue_unavailable".into(),
                message: "This engine has no genuine app main queue".into(),
                outcome: mcu_protocol::Outcome::Refused,
            });
        }
        let request = CURRENT
            .with(|current| current.borrow().clone())
            .ok_or_else(|| {
                EngineError::InvalidInput("Diagnostic requires actual request ownership".into())
            })?;
        let input = crate::action_lock::ActionLock::acquire_controlled(control)?;
        let (sender, receiver) = std::sync::mpsc::sync_channel(1);
        {
            let mut inner = self
                .inner
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if inner.jobs.len() >= 16 {
                return Err(EngineError::ActionBusy);
            }
            inner
                .jobs
                .push_back(MainQueueJob::DiagnosticStall(MainQueueStall {
                    state: Arc::downgrade(self),
                    duration: Duration::from_millis(duration_ms),
                    completed: sender,
                    _input: input,
                    _request: request,
                }));
            Self::wake(&mut inner);
        }
        let started = Instant::now();
        // The deliberately uncooperative main job still owns input after caller cancellation.
        // Its real completion or the real app watchdog, never a fabricated timeout, ends it.
        receiver
            .recv()
            .map_err(|_| EngineError::SystemOutcomeUnknown("main_queue_job_lost".into()))?;
        Ok(DiagnosticReply::Completed {
            status: "completed".into(),
            elapsed_ms: millis(started.elapsed()),
        })
    }
}
fn watchdog(weak: Weak<HealthState>) {
    loop {
        let Some(state) = weak.upgrade() else {
            return;
        };
        let terminate = {
            let now = Instant::now();
            let mut inner = state
                .inner
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if inner.requests.is_empty() {
                inner
                    .jobs
                    .retain(|job| !matches!(job, MainQueueJob::Heartbeat(_)));
                inner.heartbeat_pending = false;
                state.watching.store(false, Ordering::Release);
                return;
            }
            if !inner.heartbeat_pending {
                inner.heartbeat_pending = true;
                inner
                    .jobs
                    .push_back(MainQueueJob::Heartbeat(MainQueueHeartbeat {
                        state: Arc::downgrade(&state),
                    }));
                HealthState::wake(&mut inner);
            }
            let stale = inner.heartbeat.is_some_and(|heartbeat| {
                now.saturating_duration_since(heartbeat) > Duration::from_secs(10)
            });
            inner
                .requests
                .values()
                .find(|record| {
                    now.saturating_duration_since(record.deadline) > Duration::from_secs(10)
                        && (record.held.load(Ordering::Acquire) > 0 || stale)
                })
                .map(|record| {
                    (
                        record.method.clone(),
                        millis(now.saturating_duration_since(record.deadline)),
                    )
                })
        };
        if let Some((method, overdue)) = terminate {
            eprintln!(
                "macos-computer-use: watchdog: {method} is {overdue}ms past its deadline while input is held or the actual app main queue is stalled; terminating app"
            );
            // SIGTERM invokes the production app's recording/Desk cleanup. A blocked main queue
            // cannot run that callback; preserve a bounded final process exit in that case.
            let _ = std::thread::Builder::new()
                .name("mcu-watchdog-final-exit".into())
                .spawn(|| {
                    std::thread::sleep(Duration::from_secs(3));
                    unsafe { libc::_exit(70) }
                });
            unsafe { libc::kill(libc::getpid(), libc::SIGTERM) };
            return;
        }
        drop(state);
        std::thread::sleep(Duration::from_secs(1));
    }
}
