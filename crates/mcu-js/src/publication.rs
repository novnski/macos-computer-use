use super::*;

impl JsSession {
    /// Serialize the final publication commit with reset completion, without holding an
    /// evaluator/output lock across engine I/O. Reset invalidates the epoch immediately.
    pub async fn lock_publication(
        &self,
        generation: u64,
        reset: &CancellationToken,
        cancellation: &CancellationToken,
        deadline: Instant,
    ) -> Result<tokio::sync::OwnedMutexGuard<()>, JsError> {
        let gate = self.inner.publication_gate.clone();
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Err(JsError::new("timeout", "publication gate timed out"));
        }
        let guard = tokio::select! {
            biased;
            _ = cancellation.cancelled() => return Err(JsError::new("cancelled", "publication was cancelled")),
            _ = reset.cancelled() => return Err(JsError::new("generation_invalidated", "JavaScript runtime was reset")),
            _ = self.inner.lifetime.cancelled() => return Err(JsError::new("cancelled", "session was closed")),
            result = tokio::time::timeout(remaining, gate.lock_owned()) => result.map_err(|_| JsError::new("timeout", "publication gate timed out"))?,
        };
        if cancellation.is_cancelled()
            || reset.is_cancelled()
            || self.inner.lifetime.is_cancelled()
            || self.inner.generation.load(Ordering::SeqCst) != generation
            || Instant::now() >= deadline
        {
            return Err(JsError::new(
                "generation_invalidated",
                "JavaScript publication is no longer current",
            ));
        }
        Ok(guard)
    }

    /// Wait for an ACK admitted before reset to finish before reporting reset completion.
    pub async fn wait_publication_drain(&self, deadline: Instant) -> Result<(), JsError> {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Err(JsError::new(
                "reset_unconfirmed",
                "JavaScript was reset, but a pending publication has not drained",
            ));
        }
        let _guard = tokio::time::timeout(remaining, self.inner.publication_gate.lock())
            .await
            .map_err(|_| {
                JsError::new(
                    "reset_unconfirmed",
                    "JavaScript was reset, but a pending publication has not drained",
                )
            })?;
        Ok(())
    }
}
