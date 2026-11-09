#[cfg(target_os = "macos")]
struct PrefixPairGuard<'a> {
    options: &'a PerceptionOptions,
    control: &'a RequestControl,
    monitor: &'a native::PairMonitor,
    capture: &'a ScreenCapture,
    generation: u64,
    source_bound: bool,
}
#[cfg(target_os = "macos")]
impl LocalEngine {
    fn apply_suffix_pair_guard(&self, before: &mut Observation, after: &mut Observation, guard: PrefixPairGuard<'_>) -> Result<(), EngineError> {
        let PrefixPairGuard { options, control, monitor, capture, generation, source_bound } = guard;
        if ELEMENT_ONLY_SUFFIX_FALLBACK_ENABLED {
            let current_generation = {
                self.perception.lock().unwrap_or_else(std::sync::PoisonError::into_inner).generation
            };
            if !source_bound && options.include_screenshot
                && options.text.is_none() && options.marks.is_none()
                && !options.observe.include_blockers
                && monitor.generation() == 0 && current_generation == generation
                && let Some(prefix) = membership_suffix_candidate(before, after, capture.frame)
            {
                self.interventions.validate(&before.intervention)?;
                self.interventions.validate(&after.intervention)?;
                    native::perception_validate_capture(capture, control)?;
                self.observation_store().trim_unpublished_prefix(after, prefix, control.session_id())?;
                before.elements.truncate(prefix);
                before.authority_mode = ObservationAuthorityMode::RetainedElementsOnly;
            }
        }
        Ok(())
    }
}
#[cfg(target_os = "macos")]
fn pair_coherence_metadata(capture: &ScreenCapture, after: &Observation, verdict: &PairVerdict, monitor: &native::PairMonitor, started_at: &str) -> serde_json::Value {
    let mut coherence = serde_json::json!({
        "mode": if matches!(verdict, PairVerdict::Layout(_)) { "validated_layout" } else { "validated_before_after" },
        "windowId": capture.window_id,
        "stateHash": perception_state_hash(after),
        "startedAt": started_at,
        "finishedAt": chrono::Utc::now().to_rfc3339(),
        "notificationRegistrations": monitor.registrations(),
        "notificationsDuringCapture": monitor.generation(),
    });
    if let PairVerdict::Layout(changed) = verdict {
        coherence["volatile"] = serde_json::json!(changed);
    }
    coherence
}
