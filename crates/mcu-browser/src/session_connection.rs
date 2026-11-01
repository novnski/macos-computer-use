use crate::{
    BrowserClient, BrowserEndpoint, BrowserError, BrowserSession, BrowserTransport,
    session::Binding,
};
use mcu_engine::SessionResourceKind;
use std::sync::{Arc, Mutex};

// Cancellation at any await must retire a provisional lease after its admission writer drains.
struct ConnectGuard {
    manager: Arc<crate::resources::ResourceManager>,
    state: Arc<Mutex<crate::session::State>>,
    lease: Arc<crate::resources::ServerLease>,
    writer: Option<crate::resources::LeaseWrite>,
}
impl Drop for ConnectGuard {
    fn drop(&mut self) {
        drop(self.writer.take());
        self.manager
            .retire_if_unused(self.lease.clone(), &self.state);
    }
}

impl BrowserSession {
    pub(crate) async fn connect(
        &self,
        endpoint: BrowserEndpoint,
        tab: Option<i64>,
        generation: u64,
    ) -> Result<String, BrowserError> {
        let task = self.task(generation)?;
        if endpoint.protocol_version < 4 || endpoint.cleanup_protocol_version != 1 {
            return Err(BrowserError::Policy("extension_update_required"));
        }
        if endpoint
            .isolated
            .as_ref()
            .is_some_and(|profile| profile.task_id != task)
        {
            return Err(BrowserError::Scope(
                "isolated browser belongs to another task".into(),
            ));
        }
        {
            let mut state = self.state.lock().expect("browser session");
            state.bindings.retain(|_, b| !b.client.is_closed());
            if let Some((handle, _)) = state
                .bindings
                .iter()
                .find(|(_, b)| b.endpoint.id == endpoint.id && b.tab == tab)
            {
                return Ok(handle.clone());
            }
            if state.bindings.len() >= 32 {
                return Err(BrowserError::Busy);
            }
        }
        let authority = self
            .authority_identity()
            .ok_or(BrowserError::Policy("browser_requires_connected_engine"))?
            .to_owned();
        let manager = self.resources.clone();
        let reserve_state = self.state.clone();
        let resource_endpoint = endpoint.clone();
        let resource_task = task.clone();
        let (reserved, receive) = tokio::sync::oneshot::channel();
        tokio::task::spawn_blocking(move || {
            let result = manager.reserve(
                format!("{resource_task}:{}", resource_endpoint.id),
                resource_task,
                SessionResourceKind::BrowserTask,
                None,
                Some(resource_endpoint),
            );
            if let Err(Ok(lease)) = reserved.send(result) {
                manager.retire_if_unused(lease, &reserve_state);
            }
        });
        let lease = receive.await.map_err(|_| crate::artifact::error())??;
        let writer = lease.begin_write()?;
        let _guard = ConnectGuard {
            manager: self.resources.clone(),
            state: self.state.clone(),
            lease: lease.clone(),
            writer: Some(writer),
        };
        let connected = BrowserClient::connect_content_resource_scoped(
            &endpoint,
            tab,
            &task,
            &self.owner,
            &authority,
            &lease.header()?,
        )
        .await;
        let client = match connected {
            Ok(client) => Arc::new(client),
            Err(error) => return Err(error),
        };
        let mut state = self.state.lock().expect("browser session");
        if state.generation != generation || state.task != task {
            client.close();
            drop(state);
            return Err(BrowserError::Cancelled);
        }
        let handle = uuid::Uuid::new_v4().to_string();
        state.bindings.insert(
            handle.clone(),
            Binding {
                endpoint,
                client: client.clone(),
                tab,
                resource: lease.clone(),
            },
        );
        drop(state);
        self.resources
            .watch(handle.clone(), client, lease, self.state.clone());
        Ok(handle)
    }
}
