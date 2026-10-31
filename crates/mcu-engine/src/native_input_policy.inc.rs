#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct InputPolicyIdentity {
    pid: i32,
    launched_at: u64,
    bundle_id: Option<String>,
    bundle_path: Option<String>,
    executable: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct InputPolicyProcessKey {
    pid: i32,
    launched_at: u64,
    bundle_id: Option<String>,
}
impl InputPolicyIdentity {
    fn process_key(&self) -> InputPolicyProcessKey {
        InputPolicyProcessKey {
            pid: self.pid,
            launched_at: self.launched_at,
            bundle_id: self.bundle_id.clone(),
        }
    }
}

#[derive(Clone, Copy)]
struct AppInputPolicy {
    kind: PointerAppKind,
    global_pointer: bool,
    gtk: bool,
}

struct InputPolicyEntry {
    policy: Option<AppInputPolicy>,
    checked: Instant,
}
struct InputPolicyCache {
    entries: Mutex<HashMap<InputPolicyIdentity, InputPolicyEntry>>,
    ready: Mutex<HashMap<InputPolicyProcessKey, AppInputPolicy>>,
    order: Mutex<std::collections::VecDeque<InputPolicyIdentity>>,
    pending: Mutex<HashSet<InputPolicyIdentity>>,
    requests: std::sync::mpsc::SyncSender<InputPolicyIdentity>,
    jobs_started: std::sync::atomic::AtomicU64,
    jobs_finished: std::sync::atomic::AtomicU64,
    ready_hits: std::sync::atomic::AtomicU64,
}
static INPUT_POLICY_CACHE: OnceLock<std::sync::Arc<InputPolicyCache>> = OnceLock::new();

fn input_process_started(pid: i32) -> Result<u64, EngineError> {
    let mut process = std::mem::MaybeUninit::<libc::proc_bsdinfo>::zeroed();
    let read = unsafe {
        libc::proc_pidinfo(
            pid,
            libc::PROC_PIDTBSDINFO,
            0,
            process.as_mut_ptr().cast(),
            std::mem::size_of::<libc::proc_bsdinfo>() as i32,
        )
    };
    let launched_at = if read == std::mem::size_of::<libc::proc_bsdinfo>() as i32 {
        let process = unsafe { process.assume_init() };
        if process.pbi_pid != pid as u32 {
            return Err(EngineError::ElementChanged);
        }
        process
            .pbi_start_tvsec
            .checked_mul(1_000_000)
            .and_then(|seconds| seconds.checked_add(process.pbi_start_tvusec))
            .filter(|value| *value > 0)
            .ok_or(EngineError::ElementIdentityUnavailable)?
    } else {
        let native = NSRunningApplication::runningApplicationWithProcessIdentifier(pid)
            .filter(|native| !native.isTerminated())
            .ok_or(EngineError::ApplicationNotFound)?;
        let date: Option<objc2::rc::Retained<objc2::runtime::AnyObject>> =
            unsafe { objc2::msg_send![&*native, launchDate] };
        let date = date.ok_or(EngineError::ElementIdentityUnavailable)?;
        let value: f64 = unsafe { objc2::msg_send![&*date, timeIntervalSince1970] };
        if !value.is_finite() || value <= 0.0 {
            return Err(EngineError::ElementIdentityUnavailable);
        }
        value.to_bits() | (1_u64 << 63)
    };
    Ok(launched_at)
}

fn input_policy_identity(app: &RunningApplication) -> Result<InputPolicyIdentity, EngineError> {
    let native = NSRunningApplication::runningApplicationWithProcessIdentifier(app.pid)
        .filter(|native| !native.isTerminated() && native.processIdentifier() == app.pid)
        .or_else(|| {
            NSWorkspace::sharedWorkspace()
                .runningApplications()
                .iter()
                .find(|native| !native.isTerminated() && native.processIdentifier() == app.pid)
        })
        .ok_or(EngineError::ApplicationNotFound)?;
    if native.bundleIdentifier().map(|id| id.to_string()) != app.bundle_id
        || native
            .localizedName()
            .map(|name| name.to_string())
            .is_some_and(|name| name != app.name)
    {
        return Err(EngineError::ElementChanged);
    }
    let launched_at = input_process_started(app.pid)?;
    Ok(InputPolicyIdentity {
        pid: app.pid,
        launched_at,
        bundle_id: app.bundle_id.clone(),
        bundle_path: native
            .bundleURL()
            .and_then(|url| url.path())
            .map(|path| path.to_string()),
        executable: native
            .executableURL()
            .and_then(|url| url.path())
            .map(|path| path.to_string()),
    })
}

fn input_policy_cache() -> &'static std::sync::Arc<InputPolicyCache> {
    INPUT_POLICY_CACHE.get_or_init(|| {
        let (requests, receiver) = std::sync::mpsc::sync_channel::<InputPolicyIdentity>(32);
        let cache = std::sync::Arc::new(InputPolicyCache {
            entries: Mutex::new(HashMap::new()),
            ready: Mutex::new(HashMap::new()),
            order: Mutex::new(std::collections::VecDeque::new()),
            pending: Mutex::new(HashSet::new()),
            requests,
            jobs_started: std::sync::atomic::AtomicU64::new(0),
            jobs_finished: std::sync::atomic::AtomicU64::new(0),
            ready_hits: std::sync::atomic::AtomicU64::new(0),
        });
        let receiver = std::sync::Arc::new(Mutex::new(receiver));
        for _ in 0..2 {
            let cache = cache.clone();
            let receiver = receiver.clone();
            let _ = std::thread::Builder::new()
                .name("mcu-input-policy".into())
                .spawn(move || {
                    loop {
                        let request = receiver
                            .lock()
                            .unwrap_or_else(std::sync::PoisonError::into_inner)
                            .recv();
                        let Ok(identity) = request else {
                            break;
                        };
                        // All bundle filesystem reads are confined to these two bounded passive workers.
                        // Mutation preparation only looks up an exact process identity in the cache.
                        cache.jobs_started.fetch_add(1, Ordering::AcqRel);
                        let policy = classify_app_input(&identity);
                        cache.jobs_finished.fetch_add(1, Ordering::AcqRel);
                        let mut entries = cache
                            .entries
                            .lock()
                            .unwrap_or_else(std::sync::PoisonError::into_inner);
                        let mut order = cache
                            .order
                            .lock()
                            .unwrap_or_else(std::sync::PoisonError::into_inner);
                        if !entries.contains_key(&identity) {
                            while entries.len() >= 512 {
                                if let Some(oldest) = order.pop_front() {
                                    entries.remove(&oldest);
                                    if !entries
                                        .keys()
                                        .any(|key| key.process_key() == oldest.process_key())
                                    {
                                        cache
                                            .ready
                                            .lock()
                                            .unwrap_or_else(std::sync::PoisonError::into_inner)
                                            .remove(&oldest.process_key());
                                    }
                                } else {
                                    break;
                                }
                            }
                            order.push_back(identity.clone());
                        }
                        if let Some(policy) = policy {
                            cache
                                .ready
                                .lock()
                                .unwrap_or_else(std::sync::PoisonError::into_inner)
                                .entry(identity.process_key())
                                .or_insert(policy);
                        }
                        entries.insert(
                            identity.clone(),
                            InputPolicyEntry {
                                policy,
                                checked: Instant::now(),
                            },
                        );
                        drop(order);
                        drop(entries);
                        cache
                            .pending
                            .lock()
                            .unwrap_or_else(std::sync::PoisonError::into_inner)
                            .remove(&identity);
                    }
                });
        }
        cache
    })
}

fn request_input_policy(
    identity: &InputPolicyIdentity,
) -> Result<Option<AppInputPolicy>, EngineError> {
    let cache = input_policy_cache();
    if let Some(policy) = cache
        .ready
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .get(&identity.process_key())
        .copied()
    {
        cache.ready_hits.fetch_add(1, Ordering::AcqRel);
        return Ok(Some(policy));
    }
    {
        let entries = cache
            .entries
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some(entry) = entries.get(identity) {
            if entry.policy.is_some() || entry.checked.elapsed() < Duration::from_secs(1) {
                if entry.policy.is_some() {
                    cache.ready_hits.fetch_add(1, Ordering::AcqRel);
                }
                return Ok(entry.policy);
            }
        }
    }
    let mut pending = cache
        .pending
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    if pending.contains(identity) {
        return Ok(None);
    }
    if pending.len() >= 32 {
        return Err(EngineError::ActionPreparation(
            "input_policy_queue_full".into(),
        ));
    }
    pending.insert(identity.clone());
    if cache.requests.try_send(identity.clone()).is_err() {
        pending.remove(identity);
        return Err(EngineError::ActionPreparation(
            "input_policy_queue_unavailable".into(),
        ));
    }
    Ok(None)
}

fn cached_input_policy(app: &RunningApplication) -> Result<AppInputPolicy, EngineError> {
    let key = InputPolicyProcessKey {
        pid: app.pid,
        launched_at: input_process_started(app.pid)?,
        bundle_id: app.bundle_id.clone(),
    };
    let Some(cache) = INPUT_POLICY_CACHE.get() else {
        return Err(EngineError::ActionPreparation(
            "input_policy_pending: observe the app before input".into(),
        ));
    };
    let value = cache
        .ready
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .get(&key)
        .copied();
    if let Some(value) = value {
        cache.ready_hits.fetch_add(1, Ordering::AcqRel);
        Ok(value)
    } else {
        Err(EngineError::ActionPreparation(
            "input_policy_pending_or_unreadable: observe the app before input".into(),
        ))
    }
}

fn input_policy_for_read(
    app: &RunningApplication,
    control: Option<&RequestControl>,
) -> Result<(), EngineError> {
    let identity = input_policy_identity(app)?;
    let deadline = Instant::now() + Duration::from_secs(2);
    loop {
        if let Some(control) = control {
            control.check_before_dispatch()?;
        }
        if request_input_policy(&identity)?.is_some() {
            return Ok(());
        }
        let cache = input_policy_cache();
        let pending = cache
            .pending
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .contains(&identity);
        if !pending || Instant::now() >= deadline {
            return Err(EngineError::ActionPreparation(
                "input_policy_classification_unavailable".into(),
            ));
        }
        std::thread::sleep(Duration::from_millis(5));
    }
}

fn pointer_app_kind_checked(app: &RunningApplication) -> Option<PointerAppKind> {
    cached_input_policy(app).ok().map(|policy| policy.kind)
}
fn pointer_app_kind(app: &RunningApplication) -> Result<PointerAppKind, EngineError> {
    cached_input_policy(app).map(|policy| policy.kind)
}

pub(super) fn warm_input_policy(
    app: &RunningApplication,
    control: &RequestControl,
) -> Result<(), EngineError> {
    match input_policy_for_read(app, Some(control)) {
        Ok(()) => Ok(()),
        Err(error) => {
            control.check_before_dispatch()?;
            if matches!(
                error,
                EngineError::ApplicationNotFound | EngineError::ElementChanged
            ) {
                Err(error)
            } else {
                Ok(())
            }
        }
    }
}

pub(super) fn is_global_pointer_app(app: &RunningApplication) -> Result<bool, EngineError> {
    cached_input_policy(app).map(|policy| policy.global_pointer)
}

fn input_policy_runtime_status() -> serde_json::Value {
    let Some(cache) = INPUT_POLICY_CACHE.get() else {
        return serde_json::json!({"initialized":false});
    };
    serde_json::json!({"initialized":true,"entries":cache.entries.lock().unwrap_or_else(std::sync::PoisonError::into_inner).len(),"pending":cache.pending.lock().unwrap_or_else(std::sync::PoisonError::into_inner).len(),"jobsStarted":cache.jobs_started.load(Ordering::Acquire),"jobsFinished":cache.jobs_finished.load(Ordering::Acquire),"readyHits":cache.ready_hits.load(Ordering::Acquire),"maxWorkers":2,"maxEntries":512})
}
