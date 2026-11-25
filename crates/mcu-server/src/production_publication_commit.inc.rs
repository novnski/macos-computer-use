// Engine commits and revocations for witnessed observation publications.
impl super::MigrationServer {
    pub(super) async fn published_probe_observation(
        &self,
        observation: mcu_engine::Observation,
        format: super::RustObserveFormat,
        filter: super::RustObserveFilter,
        include_blockers: bool,
        trace: mcu_protocol::TraceContext,
        cancellation: tokio_util::sync::CancellationToken,
    ) -> CallToolResult {
        let id = observation.observation_id.clone();
        let mut result = super::present_observation(observation, format, filter, include_blockers);
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(2);
        if self
            .commit_observation_publication(id.clone(), None, trace.child(), cancellation, deadline)
            .await
            .is_err()
        {
            self.engine_caller()
                .revoke_authority(vec![id], Vec::new(), trace)
                .await;
            publication_unconfirmed(&mut result, true);
        }
        result
    }

    /// Commits already-published owner-bound IDs of one look at the handler handoff boundary.
    /// A pair publishes in one engine transaction, so neither alias can be left half published.
    pub(super) async fn commit_observation_publication(
        &self,
        observation_id: String,
        capture_id: Option<String>,
        trace: mcu_protocol::TraceContext,
        cancellation: tokio_util::sync::CancellationToken,
        deadline: std::time::Instant,
    ) -> Result<(), mcu_engine::EngineError> {
        let response = self
            .engine_caller()
            .call(
                mcu_engine::EngineRequest::ObservationPublished {
                    observation_id,
                    capture_id,
                },
                trace,
                cancellation,
                Some(deadline),
                std::time::Duration::ZERO,
            )
            .await?;
        match response {
            EngineResponse::ObservationPublished => Ok(()),
            _ => Err(mcu_engine::EngineError::Transport(
                "engine returned a mismatched observation publication response".into(),
            )),
        }
    }
}
