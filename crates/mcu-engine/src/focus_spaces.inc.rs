impl FocusGuard {
    fn tick_spaces(&self) {
        let Some(front_pid) = frontmost_pid() else {
            return;
        };
        if user_input_recent() {
            return;
        }
        let now = Instant::now();
        let candidates = {
            let state = self
                .state
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if state.incident_until.is_some_and(|until| now < until)
                || state
                    .targets
                    .values()
                    .any(|target| now < target.allowed_until)
            {
                return;
            }
            state
                .targets
                .iter()
                .filter(|(pid, target)| {
                    **pid != front_pid && (target.in_flight > 0 || now < target.causal_until)
                })
                .filter_map(|(pid, target)| {
                    target
                        .space_baseline
                        .as_ref()
                        .filter(|baseline| {
                            crate::native::desktop_focus_baseline_pid(baseline) == front_pid
                        })
                        .map(|baseline| (*pid, baseline.clone()))
                })
                .collect::<Vec<_>>()
        };
        for (target_pid, baseline) in candidates {
            if !crate::native::desktop_space_changed(&baseline) {
                continue;
            }
            {
                let mut state = self
                    .state
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                if user_input_recent()
                    || state
                        .targets
                        .values()
                        .any(|target| Instant::now() < target.allowed_until)
                {
                    return;
                }
                let recent = state.reverts.entry(target_pid).or_default();
                recent.retain(|at| now.saturating_duration_since(*at) < Duration::from_secs(10));
                if recent.len() >= 3 {
                    return;
                }
                recent.push(now);
                state.incident_until = Some(now + Duration::from_secs(1));
            }
            let restored = crate::native::desktop_restore_focus_baseline(&baseline);
            let mut state = self
                .state
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if !restored && let Some(target) = state.targets.get_mut(&target_pid) {
                target.space_baseline = None;
            }
            push_event(
                &mut state,
                FocusGuardEvent {
                    kind: "space_switch_reverted".into(),
                    target_pid,
                    previous_pid: Some(front_pid),
                    restored: Some(restored),
                    method: Some("AXRaiseExactPreviousWindow".into()),
                    reason: (!restored).then(|| "prior_space_restore_unconfirmed".into()),
                },
            );
            return;
        }
    }
}
