//! Read-only liveness for retained browser pixels. This never creates input authority.
use std::sync::{Arc, Mutex, Weak};

use crate::{BrowserClient, BrowserError, session::State};

#[derive(Clone)]
pub struct BrowserImageProvenance {
    state: Weak<Mutex<State>>,
    client: Weak<BrowserClient>,
    handle: String,
    generation: u64,
    tab: Option<i64>,
}

impl BrowserImageProvenance {
    pub(crate) fn new(
        state: &Arc<Mutex<State>>,
        handle: &str,
        generation: u64,
        client: &Arc<BrowserClient>,
        tab: Option<i64>,
    ) -> Self {
        Self {
            state: Arc::downgrade(state),
            client: Arc::downgrade(client),
            handle: handle.to_owned(),
            generation,
            tab,
        }
    }

    pub fn validate(&self) -> Result<(), BrowserError> {
        let state = self.state.upgrade().ok_or(BrowserError::Cancelled)?;
        let client = self.client.upgrade().ok_or(BrowserError::Cancelled)?;
        let state = state.lock().expect("browser image provenance");
        if state.generation != self.generation || client.is_closed() {
            return Err(BrowserError::Cancelled);
        }
        let valid = state.bindings.get(&self.handle).is_some_and(|binding| {
            binding.tab == self.tab
                && Arc::ptr_eq(&binding.client, &client)
                && !binding.client.is_closed()
        });
        if !valid {
            return Err(BrowserError::Scope(
                "browser screenshot source was closed or replaced".into(),
            ));
        }
        Ok(())
    }
}
