//! Turn completion releases temporary resources while ordinary browser handles stay usable.
use crate::{BrowserControl, BrowserError, BrowserRequest, BrowserSession, BrowserTransport};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    time::{Duration, Instant},
};
impl BrowserSession {
    pub async fn turn_ended(&self) -> Result<Value, BrowserError> {
        let (clients, profiles) = {
            let mut state = self.state.lock().expect("browser session");
            let mut clients = HashMap::new();
            state.bindings.retain(|_, binding| {
                if binding.endpoint.isolated.is_some() {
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
            (clients, profiles)
        };
        let until = Instant::now() + Duration::from_secs(10);
        let mut endpoints = 0;
        let mut failed = 0;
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
        Ok(
            json!({"browserEndpoints":endpoints,"isolatedProfilesClosed":closed,"ordinaryHandlesPreserved":true}),
        )
    }
}
