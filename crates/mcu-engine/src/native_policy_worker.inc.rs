static POLICY_PREFERENCE_READS: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
static POLICY_CATEGORY_READS: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
static POLICY_WORKER_WAKES: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
static POLICY_WORKER_PARKED: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(false);
static POLICY_WORKER_STARTED: OnceLock<bool> = OnceLock::new();
static POLICY_WORK: OnceLock<PolicyWorkQueue> = OnceLock::new();
std::thread_local! {static POLICY_READ_CONTROL:std::cell::RefCell<Option<RequestControl>>=const{std::cell::RefCell::new(None)};}
#[derive(Default)]
struct PolicyWork {
    consumers: HashMap<String, Instant>,
    pins: HashMap<String, usize>,
    demand: bool,
}
#[derive(Default)]
struct PolicyWorkQueue {
    state: Mutex<PolicyWork>,
    ready: std::sync::Condvar,
}
fn policy_work() -> &'static PolicyWorkQueue {
    POLICY_WORK.get_or_init(PolicyWorkQueue::default)
}
pub(super) struct PolicyScope {
    prior: Option<RequestControl>,
    session: String,
    pinned: bool,
    end: bool,
}
impl Drop for PolicyScope {
    fn drop(&mut self) {
        POLICY_READ_CONTROL.with(|value| *value.borrow_mut() = self.prior.take());
        let queue = policy_work();
        let mut state = queue
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if self.pinned {
            if let Some(count) = state.pins.get_mut(&self.session) {
                *count = count.saturating_sub(1);
                if *count == 0 {
                    state.pins.remove(&self.session);
                }
            }
        }
        if self.end {
            state.consumers.remove(&self.session);
        }
        if self.pinned || self.end {
            queue.ready.notify_all();
        }
    }
}
pub(super) fn policy_scope(
    control: &RequestControl,
    passive: bool,
    consumer: bool,
    end: bool,
) -> Result<PolicyScope, EngineError> {
    initialize_policy_cache();
    let queue = policy_work();
    let mut state = queue
        .state
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    state
        .consumers
        .retain(|_, at| at.elapsed() < Duration::from_secs(60));
    if consumer {
        if state.consumers.len() >= 256 && !state.consumers.contains_key(control.session_id()) {
            return Err(policy_failure(
                "policy_capacity",
                "Policy consumer capacity is full; nothing was sent",
            ));
        }
        state
            .consumers
            .insert(control.session_id().into(), Instant::now());
        *state.pins.entry(control.session_id().into()).or_default() += 1;
        queue.ready.notify_all();
    }
    let prior = POLICY_READ_CONTROL.with(|value| value.replace(passive.then(|| control.clone())));
    Ok(PolicyScope {
        prior,
        session: control.session_id().into(),
        pinned: consumer,
        end,
    })
}
pub(super) fn policy_stop_consumers() {
    let queue = policy_work();
    queue
        .state
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .consumers
        .clear();
    queue.ready.notify_all();
}
pub(super) fn policy_recording_pin(session: &str) -> PolicyScope {
    let control = RequestControl::for_session(session);
    policy_scope(&control, false, true, false).unwrap_or_else(|_| PolicyScope {
        prior: None,
        session: session.into(),
        pinned: false,
        end: false,
    })
}
fn policy_demand_refresh() {
    let queue = policy_work();
    queue
        .state
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .demand = true;
    queue.ready.notify_all();
}
fn policy_wait() {
    let queue = policy_work();
    let state = queue
        .state
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    drop(queue.ready.wait_timeout(state, Duration::from_millis(10)));
}
pub(super) fn initialize_policy_cache() {
    POLICY_WORKER_STARTED.get_or_init(|| {
        let _ = publish_interface_policy();
        std::thread::Builder::new()
            .name("mcu-policy-read".into())
            .spawn(policy_worker)
            .is_ok()
    });
}
fn policy_worker() {
    let mut next = Instant::now();
    loop {
        let queue = policy_work();
        let active = {
            let mut state = queue
                .state
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            loop {
                state
                    .consumers
                    .retain(|_, at| at.elapsed() < Duration::from_secs(60));
                let active = !state.consumers.is_empty() || !state.pins.is_empty();
                if state.demand || policy_categories_pending() || (active && Instant::now() >= next)
                {
                    state.demand = false;
                    break active;
                }
                POLICY_WORKER_PARKED.store(!active, std::sync::atomic::Ordering::Release);
                state = if active {
                    queue
                        .ready
                        .wait_timeout(state, next.saturating_duration_since(Instant::now()))
                        .unwrap_or_else(std::sync::PoisonError::into_inner)
                        .0
                } else {
                    queue
                        .ready
                        .wait(state)
                        .unwrap_or_else(std::sync::PoisonError::into_inner)
                };
                POLICY_WORKER_PARKED.store(false, std::sync::atomic::Ordering::Release);
                POLICY_WORKER_WAKES.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            }
        };
        objc2::rc::autoreleasepool(|_| {
            if Instant::now() >= next {
                refresh_policy_snapshot();
                next = Instant::now() + Duration::from_millis(250);
            }
            let categories_active = active
                && block_policy_cache()
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner)
                    .values
                    .as_ref()
                    .is_some_and(|policy| policy.block_finance || policy.block_developer_tools);
            refresh_policy_categories(categories_active);
        });
        queue.ready.notify_all();
    }
}
pub(super) fn policy_cache_status() -> serde_json::Value {
    let state = policy_work()
        .state
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let cache = block_policy_cache()
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    serde_json::json!({"available":POLICY_WORKER_STARTED.get().copied().unwrap_or(false),"parked":POLICY_WORKER_PARKED.load(std::sync::atomic::Ordering::Acquire),"warm":cache.fresh(&settings_domain())&&cache.values.is_some(),"generation":cache.generation,"activeConsumers":state.consumers.len(),"activePins":state.pins.values().sum::<usize>(),"preferenceReads":POLICY_PREFERENCE_READS.load(std::sync::atomic::Ordering::Relaxed),"categoryReads":POLICY_CATEGORY_READS.load(std::sync::atomic::Ordering::Relaxed),"workerWakeups":POLICY_WORKER_WAKES.load(std::sync::atomic::Ordering::Relaxed)})
}

pub(super) fn policy_release_session(session: &str) {
    let queue = policy_work();
    queue
        .state
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .consumers
        .remove(session);
    queue.ready.notify_all();
}
