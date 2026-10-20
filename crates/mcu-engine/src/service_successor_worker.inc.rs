// AX calls are synchronous and may outlive their configured timeout. Late reads detach until
// macOS returns; cap them so repeated hangs degrade safely instead of accumulating threads.
const MAX_IN_FLIGHT_SUCCESSOR_READS: usize = 4;
static IN_FLIGHT_SUCCESSOR_READS: std::sync::atomic::AtomicUsize =
    std::sync::atomic::AtomicUsize::new(0);

struct SuccessorReadPermit;

impl SuccessorReadPermit {
    fn acquire() -> Option<Self> {
        let mut current = IN_FLIGHT_SUCCESSOR_READS.load(Ordering::Acquire);
        loop {
            if current >= MAX_IN_FLIGHT_SUCCESSOR_READS {
                return None;
            }
            match IN_FLIGHT_SUCCESSOR_READS.compare_exchange_weak(
                current,
                current + 1,
                Ordering::AcqRel,
                Ordering::Acquire,
            ) {
                Ok(_) => return Some(Self),
                Err(actual) => current = actual,
            }
        }
    }
}

impl Drop for SuccessorReadPermit {
    fn drop(&mut self) {
        IN_FLIGHT_SUCCESSOR_READS.fetch_sub(1, Ordering::AcqRel);
    }
}

enum PassiveSuccessorRead {
    Completed(Box<Result<(Observation, bool), EngineError>>),
    Deadline,
    Unavailable,
}

struct SuccessorWait<'a> {
    control: &'a RequestControl,
    app: &'a RunningApplication,
    intervention: &'a InterventionStatus,
    lease: Option<&'a foreground::ForegroundLease>,
}

impl LocalEngine {
    fn bounded_successor_read(
        &self,
        options: &ObserveOptions,
        ttl: Duration,
        deadline: Instant,
        prior: &Arc<Vec<ObservedElement>>,
        wait: &SuccessorWait<'_>,
    ) -> Result<PassiveSuccessorRead, EngineError> {
        self.successor_checkpoint(wait.control, wait.app, wait.intervention, wait.lease)?;
        if Instant::now() >= deadline {
            return Ok(PassiveSuccessorRead::Deadline);
        }
        let Some(permit) = SuccessorReadPermit::acquire() else {
            self.successor_checkpoint(wait.control, wait.app, wait.intervention, wait.lease)?;
            return Ok(PassiveSuccessorRead::Unavailable);
        };
        let options = options.clone();
        let prior = Arc::clone(prior);
        let worker_control = wait.control.clone();
        let observation_id = Uuid::new_v4().to_string();
        let (sender, receiver) = std::sync::mpsc::sync_channel(1);
        let spawned = std::thread::Builder::new()
            .name("mcu-successor-ax".to_string())
            .spawn(move || {
                let _permit = permit;
                // The worker only performs a passive native read. It never sees the store, the
                // intervention read, or the lease; a late reply has no authority to publish.
                let result = native::observe_successor(
                    &options,
                    observation_id,
                    ttl,
                    Some(&worker_control),
                    deadline,
                    prior.as_slice(),
                );
                let _ = sender.send(result);
            });
        if spawned.is_err() {
            self.successor_checkpoint(wait.control, wait.app, wait.intervention, wait.lease)?;
            return Ok(PassiveSuccessorRead::Unavailable);
        }
        loop {
            self.successor_checkpoint(wait.control, wait.app, wait.intervention, wait.lease)?;
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return Ok(PassiveSuccessorRead::Deadline);
            }
            match receiver.recv_timeout(remaining.min(Duration::from_millis(25))) {
                Ok(result) => {
                    self.successor_checkpoint(wait.control, wait.app, wait.intervention, wait.lease)?;
                    if Instant::now() >= deadline {
                        return Ok(PassiveSuccessorRead::Deadline);
                    }
                    return Ok(PassiveSuccessorRead::Completed(Box::new(result)));
                }
                Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {}
                Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => {
                    self.successor_checkpoint(wait.control, wait.app, wait.intervention, wait.lease)?;
                    return Ok(PassiveSuccessorRead::Unavailable);
                }
            }
        }
    }
}
