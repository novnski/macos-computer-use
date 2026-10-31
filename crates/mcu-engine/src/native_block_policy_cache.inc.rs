include!("native_policy_snapshot.inc.rs");
include!("native_policy_categories.inc.rs");
include!("native_policy_worker.inc.rs");

fn policy_snapshot() -> Result<std::sync::Arc<BlockPolicyValues>, EngineError> {
    initialize_policy_cache();
    let control = POLICY_READ_CONTROL.with(|value| value.borrow().clone());
    let deadline = Instant::now() + Duration::from_secs(2);
    loop {
        let domain = settings_domain();
        {
            let cache = block_policy_cache()
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if cache.fresh(&domain) {
                return cache.values.clone().ok_or_else(|| {
                    policy_failure(
                        "policy_unavailable",
                        "Saved app/site policy is malformed or unreadable; nothing was sent",
                    )
                });
            }
        }
        policy_demand_refresh();
        let Some(control) = &control else {
            return Err(policy_failure(
                "policy_refresh_pending",
                "App/site policy is not current; observe again before acting; nothing was sent",
            ));
        };
        control.check_before_dispatch()?;
        if Instant::now() >= deadline {
            return Err(policy_failure(
                "policy_refresh_timeout",
                "A bounded app/site policy refresh did not finish; nothing was sent",
            ));
        }
        policy_wait();
    }
}
fn policy_require_app(
    app: &RunningApplication,
    retained: Option<&NSRunningApplication>,
) -> Result<(), EngineError> {
    for _ in 0..2 {
        let policy = policy_snapshot()?;
        if policy.blocks_known(app) {
            return Err(EngineError::UserBlocked);
        }
        if !policy.block_finance && !policy.block_developer_tools {
            return Ok(());
        }
        if app.bundle_id.is_none() {
            return Ok(());
        }
        let discovered = if retained.is_none() {
            NSRunningApplication::runningApplicationWithProcessIdentifier(app.pid)
        } else {
            None
        };
        let native = retained
            .or(discovered.as_deref())
            .ok_or(EngineError::ApplicationNotFound)?;
        let identity = policy_application_identity(native)?;
        if identity.pid != app.pid || identity.bundle != app.bundle_id || identity.name != app.name
        {
            return Err(EngineError::ElementChanged);
        }
        let category = policy_category(&identity)?;
        if !std::sync::Arc::ptr_eq(&policy, &policy_snapshot()?) {
            continue;
        }
        if policy.blocks_category(category.as_deref()) {
            return Err(EngineError::UserBlocked);
        }
        return Ok(());
    }
    Err(policy_failure(
        "policy_changed",
        "App/site policy changed during validation; observe again; nothing was sent",
    ))
}

pub(super) fn policy_guard_app(app: &RunningApplication) -> Result<(), EngineError> {
    policy_require_app(app, None)
}
