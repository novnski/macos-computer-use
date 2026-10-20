fn record_successor_telemetry(
    telemetry: &Telemetry,
    trace: &TraceContext,
    result: &ActionResult,
) {
    let effect = result.effect.as_ref();
    let mut event = telemetry
        .event(mcu_telemetry::Level::Debug, "action_successor", Some(trace))
        .flag("authorityIssued", result.observation_id.is_some())
        .flag("requiresObservation", result.requires_observation)
        .flag("settled", effect.is_some_and(|effect| effect.settled))
        .count("settleMs", effect.map_or(0, |effect| effect.settle_ms))
        .count("successorElements", result.elements.as_ref().map_or(0, |rows| rows.len()) as u64);
    if let Some(code) = result.post_read_error.as_deref().and_then(SafeLabel::new) {
        event = event.label("postReadCode", code);
    }
    event.emit();
}
