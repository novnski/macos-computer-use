impl LocalEngine {
    /// Add guidance only after the original request has finished matching internal errors.
    /// It is a read of existing owner-bound state, never a redirect or authority grant.
    fn decorate_stale_observation(
        &self,
        observation_id: Option<&str>,
        control: &RequestControl,
        error: EngineError,
    ) -> EngineError {
        if !matches!(&error, EngineError::StaleObservation) {
            return error;
        }
        let Some(id) = observation_id else { return error; };
        let owner = control.session_id();
        let hint = self.observation_store().stale_guidance(id, owner);
        let message = match hint {
            StaleGuidance::Unknown => {
                "This observation ID is not known to this session. Obtain a fresh observation before deciding what to do; do not replay an uncertain action.".to_owned()
            }
            StaleGuidance::Known => {
                "This observation is no longer usable. Obtain a fresh observation before deciding what to do; do not replay an uncertain action.".to_owned()
            }
            StaleGuidance::PublishedReplacement(replacement, candidate) => {
                // A live store entry alone is insufficient: operator, intervention, session
                // generation and the existing publication registry must still agree.
                let current = control.check_before_dispatch().is_ok()
                    && self.require_operator(control, &candidate.app).is_ok()
                    && self.interventions.validate(&candidate.intervention).is_ok()
                    && {
                        // Match the existing store -> structured order used by publication.
                        // The final generation check and active entry form one live snapshot.
                        let mut store = self.observation_store();
                        matches!(
                            store.stale_guidance(id, owner),
                            StaleGuidance::PublishedReplacement(ref next, ref live)
                                if next == &replacement
                                    && live.created == candidate.created
                                    && live.freshness_generation == candidate.freshness_generation
                                    && live.app == candidate.app
                        ) && control.check_before_dispatch().is_ok()
                            && self.structured.require_explicit_observation(
                                owner, candidate.app.pid, candidate.freshness_generation,
                            ).is_ok()
                            // A batch's accepted look is its capture ID; the capture and the
                            // AX ID it was shown beside are one family.
                            && self.structured.published_look_id(owner, candidate.app.pid)
                                .is_ok_and(|id| id == replacement
                                    || store.same_live_family(&id, &replacement, owner))
                    };
                if current {
                    format!("This observation is no longer usable. A previously returned current observationId for this session is {replacement}. Review that result before deciding what to do; do not replay an uncertain action.")
                } else {
                    "This observation is no longer usable. Obtain a fresh observation before deciding what to do; do not replay an uncertain action.".to_owned()
                }
            }
        };
        EngineError::Remote {
            code: "stale_observation".into(),
            message,
            outcome: Outcome::Refused,
        }
    }
}
