//! Engine-launched recovery of a marker-bound browser resource, never a user's profile.
use crate::{
    BrowserError, resource_authority::ResourceAuthority, resource_marker,
    resource_marker::ResourceMarker,
};
use mcu_engine::{
    SessionResourceKind, SessionResourcePhase, SessionResourceRecovery, SessionResourceRequest,
    SessionResourceStatus,
};
use std::{io::Read, time::Duration};

fn failure() -> BrowserError {
    BrowserError::Uncertain("browser resource recovery remains unconfirmed".into())
}

fn same(expected: &SessionResourceRecovery, actual: &SessionResourceStatus) -> bool {
    actual.resource_id == expected.lease.resource_id
        && actual.lease_token == expected.lease.lease_token
        && actual.parent_session_id == expected.lease.parent_session_id
        && actual.owner == expected.lease.owner
        && actual.engine_instance_id == expected.lease.engine_instance_id
}

/// Read a bounded engine descriptor from stdin; no arguments or sensitive diagnostics are printed.
pub async fn run() -> Result<(), BrowserError> {
    let mut bytes = Vec::new();
    std::io::stdin()
        .take(16385)
        .read_to_end(&mut bytes)
        .map_err(|_| failure())?;
    if bytes.len() > 16384 {
        return Err(failure());
    }
    let recovery: SessionResourceRecovery =
        serde_json::from_slice(&bytes).map_err(|_| failure())?;
    let marker = resource_marker::read(&recovery)?;
    match recovery.kind {
        SessionResourceKind::BrowserTask => recover_task(&recovery, &marker).await,
        SessionResourceKind::IsolatedBrowser => recover_profile(&recovery, &marker).await,
    }
}

async fn recover_task(
    recovery: &SessionResourceRecovery,
    marker: &ResourceMarker,
) -> Result<(), BrowserError> {
    let endpoint_id = marker.endpoint_id.as_deref().ok_or_else(failure)?;
    let identity =
        mcu_engine::engine_socket_identity(&recovery.engine_socket).map_err(|_| failure())?;
    let until = tokio::time::Instant::now() + Duration::from_secs(20);
    loop {
        let endpoints = crate::registry::discover_in(&marker.registry, &marker.task_id).await;
        if let Some(endpoint) = endpoints.into_iter().find(|endpoint| {
            endpoint.id == endpoint_id
                && endpoint.policy_identity.as_deref() == Some(identity.as_str())
                && endpoint.protocol_version >= 4
                && endpoint.cleanup_protocol_version == 1
        }) {
            // The live native host adopts as the kernel guardian and returns success only after
            // the matching extension receipt, upload removal and engine ACK. The helper itself
            // never adopts this lease, so it cannot impersonate the host's cleanup authority.
            if crate::resources::notify(&endpoint, recovery).await.is_ok() {
                return Ok(());
            }
        }
        if tokio::time::Instant::now() >= until {
            return Err(failure());
        }
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
}

async fn recover_profile(
    recovery: &SessionResourceRecovery,
    marker: &ResourceMarker,
) -> Result<(), BrowserError> {
    let authority = ResourceAuthority::new(
        &recovery.engine_socket,
        recovery.lease.parent_session_id.clone(),
    )?;
    let adopted = {
        let authority = authority.clone();
        let request = SessionResourceRequest::Adopt {
            parent_session_id: recovery.lease.parent_session_id.clone(),
            resource_id: recovery.lease.resource_id,
            lease_token: recovery.lease.lease_token,
        };
        tokio::task::spawn_blocking(move || authority.request(request, true))
            .await
            .map_err(|_| failure())??
    };
    if !same(recovery, &adopted) {
        return Err(failure());
    }
    if adopted.phase == SessionResourcePhase::Released {
        return Ok(());
    }
    if !matches!(
        adopted.phase,
        SessionResourcePhase::Closing | SessionResourcePhase::Unknown
    ) {
        return Err(failure());
    }
    let checked_recovery = recovery.clone();
    let checked_marker = marker.clone();
    let cleaned =
        tokio::task::spawn_blocking(move || clean_profile(&checked_recovery, &checked_marker))
            .await
            .map_err(|_| failure())?;
    if cleaned.is_err() {
        let authority = authority.clone();
        let request = SessionResourceRequest::CleanupFailed {
            parent_session_id: recovery.lease.parent_session_id.clone(),
            resource_id: recovery.lease.resource_id,
            lease_token: recovery.lease.lease_token,
            code: "profile_cleanup_unconfirmed".into(),
        };
        let _ = tokio::task::spawn_blocking(move || authority.request(request, true)).await;
        return Err(failure());
    }
    let request = SessionResourceRequest::CleanupAck {
        parent_session_id: recovery.lease.parent_session_id.clone(),
        resource_id: recovery.lease.resource_id,
        lease_token: recovery.lease.lease_token,
    };
    let status = tokio::task::spawn_blocking(move || authority.request(request, true))
        .await
        .map_err(|_| failure())??;
    if !same(recovery, &status) || status.phase != SessionResourcePhase::Released {
        return Err(failure());
    }
    Ok(())
}

fn clean_profile(
    recovery: &SessionResourceRecovery,
    marker: &ResourceMarker,
) -> Result<(), BrowserError> {
    let root = resource_marker::directory(recovery)?;
    if recovery.profile_path.as_deref() != Some(root)
        || recovery.upload_root.is_some()
        || marker.recovery.profile_path.as_deref() != Some(root)
    {
        return Err(failure());
    }
    match marker.launch_phase.as_str() {
        // The parent retired its launch writer, or the kernel proved that parent exited.
        "reserved" if marker.chrome_owner.is_none() => {}
        "spawned" => stop_owned_chrome(marker)?,
        // Spawn may have happened before the owner persisted a PID/start identity.
        _ => return Err(failure()),
    }
    resource_marker::private_directory(root)?;
    resource_marker::read(recovery)?;
    std::fs::remove_dir_all(root).map_err(|_| failure())?;
    if !resource_marker::absent(root)? {
        return Err(failure());
    }
    Ok(())
}

#[cfg(target_os = "macos")]
fn stop_owned_chrome(marker: &ResourceMarker) -> Result<(), BrowserError> {
    let owner = marker.chrome_owner.as_ref().ok_or_else(failure)?;
    let group = marker
        .chrome_group
        .filter(|group| *group == owner.pid)
        .ok_or_else(failure)?;
    let executable = marker.chrome_executable.as_ref().ok_or_else(failure)?;
    let matches_owner = || match mcu_engine::process_owner_identity(owner.pid) {
        Ok(current) if current == *owner => Ok(true),
        Ok(_) => Ok(false),
        Err(error) if error.code() == "session_owner_exited" => Ok(false),
        Err(_) => Err(failure()),
    };
    if matches_owner()? {
        let mut buffer = [0_u8; libc::PROC_PIDPATHINFO_MAXSIZE as usize];
        // SAFETY: a fixed buffer receives at most its own size from the public libproc API.
        let len = unsafe {
            libc::proc_pidpath(owner.pid, buffer.as_mut_ptr().cast(), buffer.len() as u32)
        };
        if len <= 0 || unsafe { libc::getpgid(owner.pid) } != group {
            return Err(failure());
        }
        use std::os::unix::ffi::OsStrExt;
        let bytes = &buffer[..len as usize];
        let actual = std::path::Path::new(std::ffi::OsStr::from_bytes(
            bytes.strip_suffix(&[0]).unwrap_or(bytes),
        ));
        if std::fs::canonicalize(actual).ok().as_ref() != Some(executable) || !matches_owner()? {
            return Err(failure());
        }
        // Only the exact process recorded at our own spawn is signaled, never a process group.
        if unsafe { libc::kill(owner.pid, libc::SIGTERM) } != 0 {
            return Err(failure());
        }
        for _ in 0..70 {
            if !matches_owner()? {
                break;
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        if matches_owner()? {
            return Err(failure());
        }
    }
    // Do not remove a profile while any member of its isolated process group remains.
    for _ in 0..30 {
        let result = unsafe { libc::kill(-group, 0) };
        if result != 0 && std::io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH) {
            return Ok(());
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    Err(failure())
}

#[cfg(not(target_os = "macos"))]
fn stop_owned_chrome(_: &ResourceMarker) -> Result<(), BrowserError> {
    Err(failure())
}
