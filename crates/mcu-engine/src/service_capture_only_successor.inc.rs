// Reserve after a capture-only dispatch, before any optional post-action read. If the
// contract exits early, Drop makes old session looks insufficient without replaying input.
struct CaptureActionLookFence<'a> {
    registry: &'a structured::Registry,
    pid: i32,
    token: u64,
    armed: bool,
}
impl<'a> CaptureActionLookFence<'a> {
    fn reserve(registry: &'a structured::Registry, pid: i32) -> Self {
        Self { registry, pid, token: registry.reserve_generation(), armed: true }
    }
    fn record_effect(&mut self, data: &serde_json::Value) {
        if data["effect"]["kind"] == "changed" && data["postReadError"].is_null()
            && data["outcome"] != "unknown" { self.armed = false; }
    }
}
impl Drop for CaptureActionLookFence<'_> {
    fn drop(&mut self) {
        if self.armed { self.registry.require_public_look_at_least(self.pid, self.token); }
    }
}

impl LocalEngine {
    fn capture_contract_fence(&self, stored: Option<&StoredObservation>, response: &EngineResponse) -> Option<CaptureActionLookFence<'_>> {
        match (stored, response) {
            (Some(source), EngineResponse::CompatibilityAction(result))
                if source.authority_kind == ObservationAuthorityKind::Capture
                    && result.dispatched && result.requires_observation && result.late_action.is_none() =>
                Some(CaptureActionLookFence::reserve(&self.structured, source.app.pid)),
            _ => None,
        }
    }
    fn capture_only_successor(
        &self,
        stored: &StoredObservation,
        mut result: ActionResult,
        control: &RequestControl,
        lease: Option<&foreground::ForegroundLease>,
    ) -> ActionResult {
        // A capture-only ID carries private AX rows for safety checks, not public element
        // authority. Do not invent a public successor; preserve the dispatched action.
        // The public action-contract wrapper reserves its own token before its optional
        // effect/paired read. Raw compatibility callers have no such wrapper.
        if result.dispatched && result.late_action.is_none() && action_contract::current().is_none() {
            self.structured.require_public_look_after(stored.app.pid);
        }
        result.requires_observation = true;
        result.observation_id = None;
        result.expires_in_ms = None;
        result.elements = None;
        result.truncated = None;
        match self.successor_checkpoint(control, &stored.app, &stored.intervention, lease) {
            Ok(()) => result.intervention = Some(stored.intervention.clone()),
            Err(error) => {
                result.intervention = None;
                result.post_read_error = Some(error.code().to_string());
            }
        }
        result
    }

}
