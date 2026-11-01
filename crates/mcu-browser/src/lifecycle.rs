//! Turn completion releases temporary resources while ordinary browser handles stay usable.
use crate::{BrowserControl, BrowserError, BrowserRequest, BrowserSession, BrowserTransport};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    time::{Duration, Instant},
};
impl BrowserSession {
    pub(crate) fn release_binding(
        &self,
        handle: &str,
        generation: u64,
    ) -> Result<Value, BrowserError> {
        let binding = {
            let mut state = self.state.lock().expect("browser session");
            if state.generation != generation {
                return Err(BrowserError::Cancelled);
            }
            state
                .bindings
                .remove(handle)
                .ok_or_else(|| BrowserError::Scope("unknown browser handle".into()))?
        };
        self.uploads.cancel(Some(handle));
        binding.client.close();
        Ok(json!({"closed":true}))
    }
    pub fn resource_state(&self) -> Value {
        let mut value = crate::isolated_cleanup::state();
        value.as_object_mut().expect("resource state").extend(
            self.uploads
                .state()
                .as_object()
                .expect("upload state")
                .clone(),
        );
        value.as_object_mut().expect("resource state").extend(
            self.resources
                .state()
                .as_object()
                .expect("browser resource state")
                .clone(),
        );
        value["profileStorageMonitors"] = json!(crate::profile_budget::monitors());
        value["connectionCleanupTasks"] = json!(crate::client::pending_connections());
        let state = self.state.lock().expect("browser session");
        value["liveBindings"] = json!(
            state
                .bindings
                .values()
                .filter(|b| !b.client.is_closed())
                .count()
        );
        value
    }
    pub async fn wait_for_cleanup(&self, timeout: Duration) -> Result<Value, BrowserError> {
        let until = Instant::now() + timeout;
        self.uploads.retry_cleanup()?;
        crate::isolated_cleanup::wait(None, timeout).await?;
        while crate::client::pending_connections() > 0
            || crate::profile_budget::monitors() > 0
            || self.uploads.busy()
        {
            if Instant::now() >= until {
                return Err(BrowserError::Uncertain(
                    "browser connections are still closing".into(),
                ));
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        self.uploads.retry_cleanup()?;
        self.resources
            .wait(until.saturating_duration_since(Instant::now()))
            .await?;
        Ok(self.resource_state())
    }
    pub async fn shutdown(&self) -> Result<Value, BrowserError> {
        let ended = self.turn_ended().await;
        self.reset(u64::MAX);
        let cleaned = self.wait_for_cleanup(Duration::from_secs(10)).await;
        ended?;
        cleaned
    }

    pub async fn turn_ended(&self) -> Result<Value, BrowserError> {
        self.uploads.cancel(None);
        self.uploads.retry_cleanup()?;
        let (clients, profiles, isolated_leases) = {
            let mut state = self.state.lock().expect("browser session");
            let mut clients = HashMap::new();
            let mut isolated_leases = HashMap::new();
            state.bindings.retain(|_, binding| {
                if binding.endpoint.isolated.is_some() {
                    isolated_leases.insert(
                        binding.resource.recovery.lease.resource_id,
                        binding.resource.clone(),
                    );
                    binding.client.close();
                    false
                } else {
                    if !binding.client.is_closed() {
                        clients
                            .entry(binding.endpoint.id.clone())
                            .or_insert_with(|| binding.client.clone());
                    }
                    true
                }
            });
            let profiles = state
                .profiles
                .drain()
                .map(|(_, profile)| profile)
                .collect::<Vec<_>>();
            (clients, profiles, isolated_leases)
        };
        let until = Instant::now() + Duration::from_secs(10);
        let mut endpoints = 0;
        let mut failed = 0;
        for lease in isolated_leases.into_values() {
            self.resources.retire_if_unused(lease.clone(), &self.state);
            let remaining = until.saturating_duration_since(Instant::now());
            if remaining.is_zero() || lease.wait(remaining).await.is_err() {
                failed += 1;
            }
        }
        for client in clients.values() {
            let remaining = until.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                failed += 1;
                continue;
            }
            match client
                .call(
                    BrowserRequest {
                        method: "MacOSComputerUse.endTask".into(),
                        params: json!({}),
                        session_id: None,
                    },
                    BrowserControl {
                        deadline: remaining,
                        ..BrowserControl::default()
                    },
                )
                .await
            {
                Ok(_) => endpoints += 1,
                Err(_) => failed += 1,
            }
        }
        let mut closed = 0;
        for profile in profiles {
            if profile.close().await.is_ok() {
                closed += 1
            } else {
                failed += 1;
            }
        }
        if failed > 0 {
            return Err(BrowserError::Uncertain(format!(
                "turn cleanup completed {endpoints} browser endpoints and {closed} isolated profiles; {failed} resources need readback"
            )));
        }
        self.uploads.clear(None);
        self.uploads.wait(Duration::from_secs(10)).await?;
        Ok(
            json!({"browserEndpoints":endpoints,"isolatedProfilesClosed":closed,"ordinaryHandlesPreserved":true}),
        )
    }
}
