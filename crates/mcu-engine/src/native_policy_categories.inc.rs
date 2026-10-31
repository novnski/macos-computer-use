#[derive(Clone, Debug, Eq, PartialEq, Hash)]
struct PolicyAppIdentity {
    pid: i32,
    bundle: Option<String>,
    name: String,
    executable: String,
    launched: u64,
}
struct PolicyCategory {
    read_at: Option<Instant>,
    result: Option<Result<Option<String>, ()>>,
    pending: bool,
}
#[derive(Default)]
struct PolicyCategories {
    entries: HashMap<PolicyAppIdentity, PolicyCategory>,
    queue: std::collections::VecDeque<PolicyAppIdentity>,
}
static POLICY_CATEGORIES: OnceLock<Mutex<PolicyCategories>> = OnceLock::new();
fn policy_categories() -> &'static Mutex<PolicyCategories> {
    POLICY_CATEGORIES.get_or_init(|| Mutex::new(PolicyCategories::default()))
}
fn policy_application_identity(
    native: &NSRunningApplication,
) -> Result<PolicyAppIdentity, EngineError> {
    if native.isTerminated() {
        return Err(EngineError::ApplicationNotFound);
    }
    let app = application(native).ok_or(EngineError::ApplicationNotFound)?;
    let date: Option<objc2::rc::Retained<objc2::runtime::AnyObject>> =
        unsafe { objc2::msg_send![native, launchDate] };
    let date = date.ok_or(EngineError::ElementIdentityUnavailable)?;
    let launched: f64 = unsafe { objc2::msg_send![&*date, timeIntervalSince1970] };
    let executable = native
        .executableURL()
        .and_then(|url| url.path())
        .map(|path| path.to_string())
        .ok_or(EngineError::ElementIdentityUnavailable)?;
    if !launched.is_finite()
        || launched <= 0.0
        || executable.is_empty()
        || executable.len() > 4096
        || app.name.len() > 1024
        || app
            .bundle_id
            .as_ref()
            .is_some_and(|bundle| bundle.len() > 255)
    {
        return Err(EngineError::ElementIdentityUnavailable);
    }
    Ok(PolicyAppIdentity {
        pid: app.pid,
        bundle: app.bundle_id,
        name: app.name,
        executable,
        launched: launched.to_bits(),
    })
}
fn policy_category(identity: &PolicyAppIdentity) -> Result<Option<String>, EngineError> {
    let control = POLICY_READ_CONTROL.with(|value| value.borrow().clone());
    let deadline = Instant::now() + Duration::from_secs(2);
    loop {
        {
            let mut categories = policy_categories()
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if let Some(entry) = categories.entries.get(identity) {
                if entry
                    .read_at
                    .is_some_and(|at| at.elapsed() < Duration::from_secs(2))
                {
                    if let Some(result) = &entry.result {
                        return result.clone().map_err(|_| {
                            policy_failure(
                                "policy_category_unavailable",
                                "The current app's category cannot be verified; nothing was sent",
                            )
                        });
                    }
                }
            }
            if !categories.entries.contains_key(identity) && categories.entries.len() >= 64 {
                if let Some(oldest) = categories
                    .entries
                    .iter()
                    .filter(|(_, entry)| !entry.pending)
                    .min_by_key(|(_, entry)| entry.read_at)
                    .map(|(key, _)| key.clone())
                {
                    categories.entries.remove(&oldest);
                } else {
                    return Err(policy_failure(
                        "policy_capacity",
                        "App category cache is full; nothing was sent",
                    ));
                }
            }
            let entry = categories
                .entries
                .entry(identity.clone())
                .or_insert(PolicyCategory {
                    read_at: None,
                    result: None,
                    pending: false,
                });
            if !entry.pending {
                entry.pending = true;
                categories.queue.push_back(identity.clone());
            }
        }
        policy_demand_refresh();
        let Some(control) = &control else {
            return Err(policy_failure(
                "policy_refresh_pending",
                "App category is not warm for this exact process; observe again before acting; nothing was sent",
            ));
        };
        control.check_before_dispatch()?;
        if Instant::now() >= deadline {
            return Err(policy_failure(
                "policy_refresh_timeout",
                "A bounded app category refresh did not finish; nothing was sent",
            ));
        }
        policy_wait();
    }
}
fn policy_categories_pending() -> bool {
    !policy_categories()
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .queue
        .is_empty()
}
fn refresh_policy_categories(active: bool) {
    let keys = {
        let mut categories = policy_categories()
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let mut keys = Vec::new();
        while keys.len() < 16 {
            let Some(key) = categories.queue.pop_front() else {
                break;
            };
            if categories.entries.contains_key(&key) {
                keys.push(key);
            }
        }
        if active && keys.len() < 16 {
            let mut expired = categories
                .entries
                .iter()
                .filter(|(_, entry)| {
                    !entry.pending
                        && entry
                            .read_at
                            .is_none_or(|at| at.elapsed() >= Duration::from_millis(500))
                })
                .map(|(key, entry)| (key.clone(), entry.read_at))
                .collect::<Vec<_>>();
            expired.sort_by_key(|(_, at)| *at);
            for (key, _) in expired.into_iter().take(16 - keys.len()) {
                if let Some(entry) = categories.entries.get_mut(&key) {
                    entry.pending = true;
                }
                keys.push(key);
            }
        }
        keys
    };
    for key in keys {
        POLICY_CATEGORY_READS.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let result = (|| {
            let native =
                NSRunningApplication::runningApplicationWithProcessIdentifier(key.pid).ok_or(())?;
            if policy_application_identity(&native).map_err(|_| ())? != key {
                return Err(());
            }
            let category = retained_application_category(&native)?;
            if policy_application_identity(&native).map_err(|_| ())? != key {
                return Err(());
            }
            Ok(category)
        })();
        if let Some(entry) = policy_categories()
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .entries
            .get_mut(&key)
        {
            entry.result = Some(result);
            entry.read_at = Some(Instant::now());
            entry.pending = false;
        }
    }
}
