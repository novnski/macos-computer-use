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

fn finish_action_span(
    mut span: mcu_telemetry::Span,
    telemetry: &Telemetry,
    trace: &TraceContext,
    result: &ActionResult,
) {
    record_successor_telemetry(telemetry, trace, result);
    span.count(
        "successorElements",
        result.elements.as_ref().map_or(0, |elements| elements.len()) as u64,
    );
    if result.late_action.is_some() {
        span.finish(Outcome::Unknown, Some(SafeLabel::from_static("late_ax_unconfirmed")));
    } else if result.typing.as_ref().is_some_and(|typing| !typing.verified) || result.paste.as_ref().is_some_and(|paste|!paste.verified) {
        span.finish(
            Outcome::Unknown,
            Some(SafeLabel::from_static("text_readback_unconfirmed")),
        );
    } else {
        span.finish(Outcome::Success, None);
    }
}

fn finish_menu_listing_span(mut span: mcu_telemetry::Span, listing: &MenuListing) {
    span.count("menuItems", listing.items.len() as u64);
    span.count("truncated", u64::from(listing.truncated));
    span.finish(Outcome::Success, None);
}
