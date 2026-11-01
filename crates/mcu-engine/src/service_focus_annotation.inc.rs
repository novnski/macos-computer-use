impl LocalEngine {
    pub(crate) fn annotate_focus_result(
        &self,
        result: &mut EngineResponse,
        control: &RequestControl,
    ) {
        if matches!(
            result,
            EngineResponse::Capture(_) | EngineResponse::CaptureDisplay(_)
        ) {
            return;
        }
        if matches!(result,EngineResponse::FocusGuard(value) if value.get("events").is_some()) {
            return;
        }
        let events = self.focus_guard.take_session_events(control.session_id());
        if events.is_empty() {
            return;
        }
        // Serialization is restricted to the rare incident path. Value-backed high-level
        // wrappers retain the annotation without adding another socket round trip. Typed
        // observations/actions declare the field; other DTOs leave events pending for the
        // next result rather than silently dropping them during typed deserialization.
        let encoded = serde_json::to_value(&*result).ok();
        if let Some(mut wire) = encoded {
            let mut combined = wire["data"]["focusGuardEvents"]
                .as_array()
                .cloned()
                .unwrap_or_default();
            combined.extend(events.iter().cloned());
            let value = serde_json::json!(combined);
            let screenshot = wire["data"]["screenshot"]["captureId"].as_str();
            let observation = wire["data"]["observation"]["observationId"].as_str();
            if screenshot.is_some() && screenshot == observation {
                self.focus_guard
                    .return_session_events(control.session_id(), events);
                return;
            }
            if wire["data"].is_object() {
                wire["data"]["focusGuardEvents"] = value.clone();
                if let Ok(decorated) = serde_json::from_value::<EngineResponse>(wire.clone())
                    && serde_json::to_value(&decorated)
                        .ok()
                        .is_some_and(|wire| wire["data"]["focusGuardEvents"] == value)
                {
                    *result = decorated;
                    return;
                }
                if let Some(data) = wire["data"].as_object_mut() {
                    data.remove("focusGuardEvents");
                }
                if wire["data"]["observation"].is_object() {
                    let mut combined = wire["data"]["observation"]["focusGuardEvents"]
                        .as_array()
                        .cloned()
                        .unwrap_or_default();
                    combined.extend(events.iter().cloned());
                    let value = serde_json::json!(combined);
                    wire["data"]["observation"]["focusGuardEvents"] = value.clone();
                    if let Ok(decorated) = serde_json::from_value::<EngineResponse>(wire)
                        && serde_json::to_value(&decorated).ok().is_some_and(|wire| {
                            wire["data"]["observation"]["focusGuardEvents"] == value
                        })
                    {
                        *result = decorated;
                        return;
                    }
                }
            }
        }
        self.focus_guard
            .return_session_events(control.session_id(), events);
    }
}
