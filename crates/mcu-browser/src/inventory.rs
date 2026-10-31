use crate::{BrowserEndpoint, BrowserSession, discover};
use serde_json::{Value, json};
use std::collections::HashSet;
impl BrowserSession {
    pub(crate) async fn endpoints(&self) -> Vec<BrowserEndpoint> {
        let (task, owned) = {
            let state = self.state.lock().expect("browser session");
            (
                state.task.clone(),
                state.profiles.keys().cloned().collect::<HashSet<_>>(),
            )
        };
        let discovery = if task.is_empty() {
            self.owner.as_str()
        } else {
            task.as_str()
        };
        discover(discovery)
            .await
            .into_iter()
            .filter(|endpoint| {
                endpoint
                    .isolated
                    .as_ref()
                    .is_none_or(|profile| profile.task_id == task && owned.contains(&endpoint.id))
            })
            .collect()
    }
    pub async fn list(&self) -> Value {
        json!(self.endpoints().await.into_iter().map(|endpoint|json!({"id":endpoint.id,"name":endpoint.name,"type":"extension","protocolVersion":endpoint.protocol_version,"protocolSupportsContent":endpoint.protocol_version>=4,"policyReady":endpoint.policy_ready,"isolated":endpoint.isolated.is_some()})).collect::<Vec<_>>())
    }
}
