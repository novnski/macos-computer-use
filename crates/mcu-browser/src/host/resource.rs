//! Kernel-adopted browser task leases and extension-confirmed quiescence.
use super::*;
use base64::{Engine as _, engine::general_purpose::STANDARD};
use mcu_engine::{
    ProcessOwnerEvent, ProcessOwnerWatch, SessionResourceKind, SessionResourcePhase,
    SessionResourceRecovery, SessionResourceRequest, SessionResourceStatus,
};
use std::sync::atomic::{AtomicBool, Ordering};

use crate::{BrowserError, resource_authority::ResourceAuthority, resource_marker};

pub(super) struct HostLease {
    recovery: SessionResourceRecovery,
    resource: Value,
    task: String,
    authority: ResourceAuthority,
    cleanup_id: String,
    receipt: AtomicBool,
    closing: AtomicBool,
    running: AtomicBool,
    complete: AtomicBool,
    changed: tokio::sync::Notify,
    owner_watch: Mutex<Option<Arc<ProcessOwnerWatch>>>,
}

fn failure() -> BrowserError {
    BrowserError::Policy("browser_resource_unavailable")
}

pub(super) fn decode(header: &[u8]) -> Result<SessionResourceRecovery, BrowserError> {
    if header.len() > 11_000 {
        return Err(failure());
    }
    let bytes = STANDARD.decode(header).map_err(|_| failure())?;
    if bytes.len() > 8192 {
        return Err(failure());
    }
    serde_json::from_slice(&bytes).map_err(|_| failure())
}

fn same_status(expected: &SessionResourceRecovery, actual: &SessionResourceStatus) -> bool {
    actual.resource_id == expected.lease.resource_id
        && actual.lease_token == expected.lease.lease_token
        && actual.parent_session_id == expected.lease.parent_session_id
        && actual.owner == expected.lease.owner
        && actual.engine_instance_id == expected.lease.engine_instance_id
}

fn same_recovery(expected: &SessionResourceRecovery, actual: &SessionResourceRecovery) -> bool {
    same_status(expected, &actual.lease)
        && expected.engine_socket == actual.engine_socket
        && expected.kind == actual.kind
        && expected.profile_path == actual.profile_path
        && expected.upload_root == actual.upload_root
}

fn adopt_request(recovery: &SessionResourceRecovery) -> SessionResourceRequest {
    SessionResourceRequest::Adopt {
        parent_session_id: recovery.lease.parent_session_id.clone(),
        resource_id: recovery.lease.resource_id,
        lease_token: recovery.lease.lease_token,
    }
}

async fn status(lease: &HostLease) -> Result<SessionResourceStatus, BrowserError> {
    let authority = lease.authority.clone();
    let request = adopt_request(&lease.recovery);
    let result = tokio::task::spawn_blocking(move || authority.request(request, true))
        .await
        .map_err(|_| failure())??;
    if !same_status(&lease.recovery, &result) {
        return Err(failure());
    }
    Ok(result)
}

/// An engine-issued token proves the reservation; the private marker binds it to this task,
/// endpoint and socket. The engine independently obtains this host's actual Unix peer identity.
pub(super) async fn register(
    state: &Arc<State>,
    recovery: SessionResourceRecovery,
    task: Option<&str>,
    session: Option<&str>,
) -> Result<Arc<HostLease>, BrowserError> {
    if recovery.kind != SessionResourceKind::BrowserTask
        || recovery.profile_path.is_some()
        || recovery.upload_root.is_none()
        || session.is_some_and(|value| value != recovery.lease.parent_session_id)
    {
        return Err(failure());
    }
    let resource = serde_json::to_value(&recovery).map_err(|_| failure())?;
    let mut leases = state.resources.lock().await;
    if let Some(existing) = leases.get(&recovery.lease.resource_id) {
        // Phase and parent/owner state change as the engine closes the resource. Match only
        // the immutable authorized tuple; retain the original envelope for receipt matching.
        if !same_recovery(&existing.recovery, &recovery)
            || task.is_some_and(|value| value != existing.task)
        {
            return Err(failure());
        }
        return Ok(existing.clone());
    }
    // Retain bounded completed entries for duplicate cleanup replies; never evict a live lease.
    if leases.len() >= 256 {
        leases.retain(|_, lease| !lease.complete.load(Ordering::Acquire));
    }
    if leases.len() >= 256 {
        return Err(BrowserError::Busy);
    }
    let marker = resource_marker::read(&recovery)?;
    if !valid_identity(&marker.task_id)
        || task.is_some_and(|value| value != marker.task_id)
        || marker.endpoint_id.as_deref() != Some(state.endpoint.id.as_str())
        || marker.registry != crate::registry_dir()
        || !state
            .policy
            .as_ref()
            .and_then(|policy| policy.identity())
            .is_some_and(|identity| {
                mcu_engine::engine_socket_identity(&recovery.engine_socket)
                    .ok()
                    .as_deref()
                    == Some(identity.as_str())
            })
    {
        return Err(failure());
    }
    let authority = ResourceAuthority::new(
        &recovery.engine_socket,
        recovery.lease.parent_session_id.clone(),
    )?;
    let lease = Arc::new(HostLease {
        recovery,
        resource,
        task: marker.task_id,
        authority,
        cleanup_id: uuid::Uuid::new_v4().to_string(),
        receipt: AtomicBool::new(false),
        closing: AtomicBool::new(false),
        running: AtomicBool::new(false),
        complete: AtomicBool::new(false),
        changed: tokio::sync::Notify::new(),
        owner_watch: Mutex::new(None),
    });
    // Publish before adoption: a lost acknowledgement can still be retired by the owner or
    // recovered after this guardian exits. No content command is admitted on an error.
    leases.insert(lease.recovery.lease.resource_id, lease.clone());
    drop(leases);
    Ok(lease)
}

fn watch_owner(state: &Arc<State>, lease: &Arc<HostLease>) -> Result<(), BrowserError> {
    let mut current = lease.owner_watch.lock().expect("browser owner watch");
    if current.is_some() {
        return Ok(());
    }
    let watch =
        Arc::new(ProcessOwnerWatch::new(&lease.recovery.lease.owner).map_err(|_| failure())?);
    *current = Some(watch.clone());
    let state = state.clone();
    let lease = lease.clone();
    let runtime = tokio::runtime::Handle::current();
    tokio::task::spawn_blocking(move || match watch.wait() {
        Ok(ProcessOwnerEvent::Exited | ProcessOwnerEvent::Executed) => {
            runtime.spawn(async move {
                start(&state, &lease);
            });
        }
        Err(_) => {
            runtime.spawn(async move {
                fence_clients(&state, &lease);
                start(&state, &lease);
            });
        }
        Ok(ProcessOwnerEvent::Cancelled) => {}
    });
    Ok(())
}

pub(super) async fn admit(state: &Arc<State>, lease: &Arc<HostLease>) -> Result<(), BrowserError> {
    watch_owner(state, lease)?;
    let result = status(lease).await?;
    if result.phase != SessionResourcePhase::Adopted
        || result.parent_closing
        || result.owner_exited
        || lease.closing.load(Ordering::Acquire)
    {
        return Err(failure());
    }
    state
        .telemetry
        .event(Level::Debug, "browser_resource_adopted", None)
        .emit();
    Ok(())
}

pub(super) fn scope(lease: &HostLease) -> Value {
    lease.resource.clone()
}

pub(super) fn id(lease: &HostLease) -> uuid::Uuid {
    lease.recovery.lease.resource_id
}

pub(super) fn closing(lease: &HostLease) -> bool {
    lease.closing.load(Ordering::Acquire)
}

pub(super) fn start(state: &Arc<State>, lease: &Arc<HostLease>) {
    if lease.complete.load(Ordering::Acquire) || lease.running.swap(true, Ordering::AcqRel) {
        return;
    }
    let state = state.clone();
    let lease = lease.clone();
    tokio::spawn(async move {
        let done = cleanup(&state, &lease).await.is_ok();
        if done {
            lease.complete.store(true, Ordering::Release);
            state
                .telemetry
                .event(Level::Debug, "browser_resource_released", None)
                .emit();
            if let Some(watch) = lease
                .owner_watch
                .lock()
                .expect("browser owner watch")
                .take()
            {
                watch.cancel();
            }
        } else {
            state
                .telemetry
                .event(Level::Debug, "browser_resource_cleanup_unconfirmed", None)
                .emit();
            let authority = lease.authority.clone();
            let request = SessionResourceRequest::CleanupFailed {
                parent_session_id: lease.recovery.lease.parent_session_id.clone(),
                resource_id: id(&lease),
                lease_token: lease.recovery.lease.lease_token,
                code: "browser_cleanup_unconfirmed".into(),
            };
            let _ = tokio::task::spawn_blocking(move || authority.request(request, true)).await;
        }
        lease.running.store(false, Ordering::Release);
        lease.changed.notify_waiters();
    });
}

fn fence_clients(state: &State, lease: &HostLease) {
    let clients = state.clients.lock().expect("browser clients lock");
    lease.closing.store(true, Ordering::Release);
    for client in clients
        .values()
        .filter(|client| client.resource_id == Some(id(lease)))
    {
        client.stopped.cancel();
    }
}

pub(super) async fn wait(lease: &HostLease) -> bool {
    loop {
        let notified = lease.changed.notified();
        if lease.complete.load(Ordering::Acquire) {
            return true;
        }
        if !lease.running.load(Ordering::Acquire) {
            return false;
        }
        notified.await;
    }
}

async fn cleanup(state: &Arc<State>, lease: &Arc<HostLease>) -> Result<(), BrowserError> {
    // On a newly recovered host, install a watch before adoption if the owner is still live.
    // An exact exited/reused identity needs no new watch; the engine still verifies closure.
    match mcu_engine::process_owner_identity(lease.recovery.lease.owner.pid) {
        Ok(identity) if identity == lease.recovery.lease.owner => watch_owner(state, lease)?,
        Ok(_) => {}
        Err(error) if error.code() == "session_owner_exited" => {}
        Err(_) => return Err(failure()),
    }
    // A watched owner exit can reach us just before the engine marks the lease closing.
    let until = tokio::time::Instant::now() + Duration::from_secs(5);
    loop {
        let current = status(lease).await?;
        if current.phase == SessionResourcePhase::Released {
            fence_clients(state, lease);
            return Ok(());
        }
        if matches!(
            current.phase,
            SessionResourcePhase::Closing | SessionResourcePhase::Unknown
        ) {
            break;
        }
        if tokio::time::Instant::now() >= until {
            return Err(failure());
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    fence_clients(state, lease);
    state
        .telemetry
        .event(Level::Debug, "browser_resource_closing", None)
        .emit();
    state
        .native
        .try_send(json!({
            "type":"task_end", "taskId":lease.task, "cleanupId":lease.cleanup_id,
            "resource":lease.resource
        }))
        .map_err(|_| failure())?;
    let receipt = async {
        loop {
            let notified = lease.changed.notified();
            if lease.receipt.load(Ordering::Acquire) {
                return;
            }
            notified.await;
        }
    };
    if tokio::time::timeout(Duration::from_secs(12), receipt)
        .await
        .is_err()
    {
        return Err(failure());
    }
    let recovery = lease.recovery.clone();
    tokio::task::spawn_blocking(move || resource_marker::remove_upload_root(&recovery))
        .await
        .map_err(|_| failure())??;
    let authority = lease.authority.clone();
    let request = SessionResourceRequest::CleanupAck {
        parent_session_id: lease.recovery.lease.parent_session_id.clone(),
        resource_id: id(lease),
        lease_token: lease.recovery.lease.lease_token,
    };
    let result = tokio::task::spawn_blocking(move || authority.request(request, true))
        .await
        .map_err(|_| failure())??;
    if !same_status(&lease.recovery, &result) || result.phase != SessionResourcePhase::Released {
        return Err(failure());
    }
    Ok(())
}

pub(super) async fn receipt(state: &State, packet: &Value) {
    let Ok(recovery) =
        serde_json::from_value::<SessionResourceRecovery>(packet["resource"].clone())
    else {
        return;
    };
    let leases = state.resources.lock().await;
    let Some(lease) = leases.get(&recovery.lease.resource_id) else {
        return;
    };
    if packet["type"] == "task_cleanup_done"
        && packet["taskId"] == lease.task
        && packet["cleanupId"] == lease.cleanup_id
        && packet["resource"] == lease.resource
    {
        lease.receipt.store(true, Ordering::Release);
        state
            .telemetry
            .event(Level::Debug, "browser_cleanup_receipt", None)
            .emit();
        lease.changed.notify_waiters();
    }
}

pub(super) async fn cancel_watches(state: &State) {
    for lease in state.resources.lock().await.values() {
        if let Some(watch) = lease
            .owner_watch
            .lock()
            .expect("browser owner watch")
            .take()
        {
            watch.cancel();
        }
    }
}
