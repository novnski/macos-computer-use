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

    /// Commit only already-witnessed JS results and revoke the rest. The publication guard is
    /// held across engine calls so a concurrent reset cannot report completion first.
    pub(super) async fn commit_js_publications(
        &self,
        publications: Vec<super::js_output_shape::JsPublication>,
        unwitnessed: Vec<String>,
        trace: mcu_protocol::TraceContext,
        cancellation: tokio_util::sync::CancellationToken,
        deadline: std::time::Instant,
    ) -> bool {
        let mut rejected = unwitnessed;
        let permit = match publications.first() {
            Some(first) if publications.iter().all(|item| item.generation == first.generation) => {
                self.javascript
                    .lock_publication(first.generation, &first.reset_cancellation, &cancellation, deadline)
                    .await
                    .ok()
            }
            _ => None,
        };
        let mut confirmed = permit.is_some() || publications.is_empty();
        let mut committed = Vec::new();
        if permit.is_some() {
            let mut seen = std::collections::HashSet::new();
            for publication in publications.iter().rev() {
                if !seen.insert(publication.app_pid) {
                    continue;
                }
                if !confirmed
                    || cancellation.is_cancelled()
                    || publication.reset_cancellation.is_cancelled()
                    || std::time::Instant::now() >= deadline
                {
                    confirmed = false;
                    rejected.push(publication.observation_id.clone());
                    continue;
                }
                let guarded = cancellation.child_token();
                let commit = self.commit_observation_publication(
                    publication.observation_id.clone(),
                    None,
                    trace.child(),
                    guarded.clone(),
                    deadline,
                );
                tokio::pin!(commit);
                let result = tokio::select! {
                    result = &mut commit => result,
                    _ = publication.reset_cancellation.cancelled() => { guarded.cancel(); commit.await }
                };
                if result.is_err() || publication.reset_cancellation.is_cancelled() {
                    confirmed = false;
                    rejected.push(publication.observation_id.clone());
                } else {
                    committed.push(publication.observation_id.clone());
                }
            }
        } else {
            rejected.extend(publications.iter().map(|item| item.observation_id.clone()));
        }
        rejected.retain(|id| !committed.contains(id));
        for id in &committed {
            self.native_bridge.accept_candidate(id);
        }
        for id in &rejected {
            self.native_bridge.drop_candidate(id);
        }
        // Still inside the permit when one was granted, so reset cannot report completion first.
        let revoked = self
            .engine_caller()
            .revoke_authority(rejected, Vec::new(), trace.child())
            .await;
        drop(permit);
        confirmed && revoked
    }

    /// Wait for the running cell's cleanup and any admitted commit before reporting a reset.
    /// A cancelled mutation can take up to five seconds to report its outcome.
    pub(super) async fn javascript_settled(&self) -> Result<(), mcu_js::JsError> {
        let unconfirmed = || {
            mcu_js::JsError::new(
                "reset_unconfirmed",
                "JavaScript was reset, but a running cell has not finished its cleanup",
            )
        };
        let cells = self.native_bridge.cells.clone();
        let settled = tokio::time::timeout(std::time::Duration::from_secs(6), cells.write())
            .await
            .map_err(|_| unconfirmed())?;
        drop(settled);
        self.javascript
            .wait_publication_drain(std::time::Instant::now() + std::time::Duration::from_secs(2))
            .await
    }
}
