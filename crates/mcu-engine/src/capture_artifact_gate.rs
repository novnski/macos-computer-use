//! Owner-scoped private diagnostic barrier. Normal captures never wait here.
use crate::EngineError;
use std::sync::{Condvar, Mutex};
use std::time::{Duration, Instant};

#[derive(Default)]
struct State {
    owner: Option<String>,
    waiting: bool,
}
#[derive(Default)]
pub(crate) struct PublicationGate {
    state: Mutex<State>,
    changed: Condvar,
}

impl PublicationGate {
    pub(crate) fn hold(&self, owner: &str) {
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        state.owner = Some(owner.into());
        state.waiting = false;
    }
    pub(crate) fn release(&self, owner: &str) {
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if state.owner.as_deref() == Some(owner) {
            state.owner = None;
            state.waiting = false;
            self.changed.notify_all();
        }
    }
    pub(crate) fn waiting(&self) -> usize {
        usize::from(
            self.state
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .waiting,
        )
    }
    pub(crate) fn wait(&self, owner: &str) -> Result<(), EngineError> {
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if state.owner.as_deref() != Some(owner) {
            return Ok(());
        }
        state.waiting = true;
        let deadline = Instant::now() + Duration::from_secs(5);
        while state.owner.as_deref() == Some(owner) {
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                state.owner = None;
                state.waiting = false;
                return Err(super::error(
                    "capture_artifact_io",
                    "private publication barrier timed out",
                ));
            }
            state = self
                .changed
                .wait_timeout(state, remaining)
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .0;
        }
        Ok(())
    }
}
