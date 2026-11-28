use super::production_errors::{PublicError, PublicResult};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    sync::{Mutex, OnceLock},
    time::{Duration, Instant},
};
use tokio_util::sync::CancellationToken;

#[derive(Default)]
struct Registry {
    active: HashMap<String, CancellationToken>,
    precancelled: HashMap<String, Instant>,
}
static REGISTRY: OnceLock<Mutex<Registry>> = OnceLock::new();
fn registry() -> &'static Mutex<Registry> {
    REGISTRY.get_or_init(Default::default)
}
pub(super) struct WaitRegistration(String);
impl Drop for WaitRegistration {
    fn drop(&mut self) {
        registry()
            .lock()
            .expect("worker waits")
            .active
            .remove(&self.0);
    }
}

pub(super) fn register(id: &str, token: CancellationToken) -> PublicResult<WaitRegistration> {
    if id.is_empty() || id.len() > 100 {
        return Err(PublicError::invalid("waitId must be 1–100 bytes"));
    }
    let mut state = registry().lock().expect("worker waits");
    state
        .precancelled
        .retain(|_, at| at.elapsed() < Duration::from_secs(120));
    if state.precancelled.remove(id).is_some() {
        token.cancel();
    }
    if state.active.contains_key(id) {
        return Err(PublicError::invalid("waitId is already active"));
    }
    if state.active.len() >= 64 {
        return Err(PublicError::invalid("wait_limit: at most 64 waits may run"));
    }
    state.active.insert(id.into(), token);
    Ok(WaitRegistration(id.into()))
}

pub(super) fn cancel(args: &Value) -> PublicResult<Value> {
    let ids = args["waitIds"]
        .as_array()
        .filter(|ids| !ids.is_empty() && ids.len() <= 64)
        .ok_or_else(|| PublicError::invalid("waitIds must contain 1–64 wait IDs"))?;
    let mut state = registry().lock().expect("worker waits");
    state
        .precancelled
        .retain(|_, at| at.elapsed() < Duration::from_secs(120));
    let mut cancelled = 0;
    let mut precancelled = 0;
    for id in ids {
        let id = id
            .as_str()
            .filter(|id| !id.is_empty() && id.len() <= 100)
            .ok_or_else(|| PublicError::invalid("invalid wait ID"))?;
        if let Some(token) = state.active.get(id) {
            token.cancel();
            cancelled += 1;
        } else if state.precancelled.len() < 256 {
            state.precancelled.insert(id.into(), Instant::now());
            precancelled += 1;
        }
    }
    Ok(json!({"cancelled":cancelled,"precancelled":precancelled}))
}
