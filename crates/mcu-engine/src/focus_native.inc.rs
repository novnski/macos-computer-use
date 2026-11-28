#[link(name = "CoreGraphics", kind = "framework")]
unsafe extern "C" {
    fn CGPreflightListenEventAccess() -> bool;
}

fn push_event(state: &mut State, event: FocusGuardEvent) {
    *state.counts.entry(event.kind.clone()).or_default() += 1;
    state.last_event_at = Some(chrono::Utc::now().to_rfc3339());
    if let Some(target) = state.targets.get(&event.target_pid) {
        for session in &target.sessions {
            let pending = state.pending_events.entry(session.clone()).or_default();
            pending.push(legacy_focus_event(&event));
            if pending.len() > 50 {
                pending.drain(..pending.len() - 50);
            }
        }
    }
    state.events.push(event);
    if state.events.len() > 50 {
        state.events.drain(..state.events.len() - 50);
    }
}

fn user_input_recent() -> bool {
    [1_u32, 3, 12, 22, 25, 29, 30, 31, 32]
        .into_iter()
        .any(|event_type| {
            // SAFETY: this is a read-only CoreGraphics HID event-age query.
            (unsafe { CGEventSourceSecondsSinceLastEventType(1, event_type) })
                < USER_INPUT_WINDOW_SECONDS
        })
}
