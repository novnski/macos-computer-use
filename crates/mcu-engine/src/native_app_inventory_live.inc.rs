// Workspace snapshots may lag. Resolve a bounded PID census via fixed AppKit exception frames.
struct InventoryLive {
    pids: HashMap<i32, (u64, Option<std::path::PathBuf>)>,
    paths: HashSet<std::path::PathBuf>,
    suppressed: HashSet<std::path::PathBuf>,
    unknown_bundles: HashSet<String>,
    unverified_paths: HashSet<std::path::PathBuf>,
    unidentified: bool,
    retained_bytes: usize,
}
enum InventoryLivePath {
    Gone,
    Filtered,
    Running { path: Option<std::path::PathBuf>, bundle_id: Option<String> },
}
fn inventory_system_ui(bundle: Option<&str>) -> bool {
    matches!(bundle, Some("com.apple.controlcenter" | "com.apple.systemuiserver" |
        "com.apple.notificationcenterui" | "com.apple.dock" | "com.apple.WindowManager" |
        "com.apple.Spotlight" | "com.apple.MenuBarAgent" | "com.apple.TextInputMenuAgent"))
}
fn inventory_accept_prohibited(native: &InventoryApp) -> bool {
    let candidate = RunningApplication { pid: native.pid, name: String::new(), bundle_id: native.bundle.clone(),
        active: false, activation_policy: ActivationPolicy::Accessory };
    native.pid > 0 && !native.terminated && native.policy == 2 && inventory_system_ui(native.bundle.as_deref())
        && !is_worker(&candidate) && protected_kind(&candidate).is_none()
}
fn inventory_account(live: &mut InventoryLive, bytes: usize) -> Result<(), EngineError> {
    live.retained_bytes = live.retained_bytes.checked_add(bytes)
        .filter(|value| *value <= 8 * 1024 * 1024)
        .ok_or_else(|| inventory_app_error("application inventory retained byte limit exceeded"))?;
    Ok(())
}
fn inventory_push_live(entry: super::ApplicationInventoryEntry, live: &mut InventoryLive,
                       entries: &mut Vec<super::ApplicationInventoryEntry>) -> Result<(), EngineError> {
    if entry.bundle_id.len() > 2048 || entry.name.len() > 4096 || entry.path.len() > 4096 ||
        entry.canonical_path.len() > 4096 || entries.len() >= 4096 {
        return Err(inventory_app_error("application inventory field or entry limit exceeded"));
    }
    let bytes = entry.bundle_id.len() + entry.name.len() + entry.path.len() + entry.canonical_path.len() + 256;
    inventory_account(live, bytes)?;
    entries.push(entry);
    Ok(())
}
fn inventory_process_ids(control: &RequestControl) -> Result<Vec<i32>, EngineError> {
    const MAX_PIDS: usize = 16_384;
    const PROC_ALL_PIDS: u32 = 1; // public <sys/proc_info.h>
    let mut pids = vec![0_i32; MAX_PIDS];
    control.check_before_dispatch()?;
    // SAFETY: the buffer holds MAX_PIDS writable pid_t values; byte size fits in c_int.
    let bytes = unsafe {
        libc::proc_listpids(PROC_ALL_PIDS, 0, pids.as_mut_ptr().cast(),
            (pids.len() * std::mem::size_of::<i32>()) as i32)
    };
    if bytes <= 0 || bytes as usize >= pids.len() * std::mem::size_of::<i32>()
        || !(bytes as usize).is_multiple_of(std::mem::size_of::<i32>()) {
        return Err(inventory_app_error("running process inventory is unavailable or incomplete"));
    }
    pids.truncate(bytes as usize / std::mem::size_of::<i32>());
    pids.retain(|pid| *pid > 0);
    Ok(pids)
}
// A stale AppKit answer is not proof of process exit. Only a kernel ESRCH establishes Gone;
// a reused PID or unavailable/matching birth identity makes the inventory incomplete.
fn inventory_gone_or_incomplete(pid: i32, started: u64) -> Result<InventoryLivePath, EngineError> {
    if process_missing(pid) { return Ok(InventoryLivePath::Gone); }
    match inventory_process_started(pid) {
        Ok(current) if current != started => Err(inventory_app_error("running PID was reused during AppKit lookup")),
        Ok(_) => Err(inventory_app_error("kernel-live application identity is not confirmed by AppKit")),
        Err(_) if process_missing(pid) => Ok(InventoryLivePath::Gone),
        Err(_) => Err(inventory_app_error("running application kernel identity is unavailable")),
    }
}
// AppKit also lists background processes owned by other users, whose kernel birth reads return
// EPERM. One AppKit places outside regular, accessory and recognized system UI apps can never be a
// live row, so it must not fail the whole inventory. It is not proof that an app is stopped, so its
// identity is kept: an installed row it could match stays incomplete. Everything else fails closed.
fn inventory_unreadable_background(pid: i32, live: &mut InventoryLive) -> Result<bool, EngineError> {
    // SAFETY: kill(pid, 0) sends no signal. EPERM proves the process exists under another user.
    let other_user = (unsafe { libc::kill(pid, 0) }) != 0
        && std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM);
    if !other_user { return Ok(false); }
    let Some(native) = inventory_appkit_pid(pid, false)? else { return Ok(false); };
    if native.pid != pid || native.terminated || native.policy != 2 || inventory_system_ui(native.bundle.as_deref()) {
        return Ok(false);
    }
    let path = match native.path.as_deref().map(std::fs::canonicalize) {
        Some(Ok(path)) => Some(path),
        Some(Err(error)) if error.kind() != std::io::ErrorKind::NotFound => return Ok(false),
        _ => None,
    };
    let bundle = native.bundle.filter(|id| !id.is_empty());
    if path.is_none() && bundle.is_none() { live.unidentified = true; }
    if let Some(path) = path {
        if path.as_os_str().len() > 4096 { return Err(inventory_app_error("running path exceeds limit")); }
        inventory_account(live, path.as_os_str().len() + 128)?;
        live.unverified_paths.insert(path);
    }
    if let Some(bundle) = bundle {
        if bundle.len() > 2048 { return Err(inventory_app_error("application inventory field or entry limit exceeded")); }
        inventory_account(live, bundle.len() + 128)?;
        live.unknown_bundles.insert(bundle);
    }
    Ok(true)
}
fn inventory_live_app(pid: i32, live: &mut InventoryLive,
                      entries: &mut Vec<super::ApplicationInventoryEntry>) -> Result<InventoryLivePath, EngineError> {
    if pid <= 0 || process_missing(pid) { return Ok(InventoryLivePath::Gone); }
    let started = match inventory_process_started(pid) {
        Ok(started) => started,
        Err(_) if process_missing(pid) => return Ok(InventoryLivePath::Gone),
        Err(error) => {
            if inventory_unreadable_background(pid, live)? { return Ok(InventoryLivePath::Filtered); }
            return Err(error);
        }
    };
    let Some(native) = inventory_appkit_pid(pid, false)? else {
        return inventory_gone_or_incomplete(pid, started);
    };
    if native.pid != pid || native.terminated { return inventory_gone_or_incomplete(pid, started); }
    let decision = inventory_decision(&native);
    match decision.as_ref().err().copied() {
        Some("name_unavailable" | "empty_name") => return Err(inventory_app_error("running application name is unavailable")),
        Some("unsupported_activation_policy") if native.policy != 2 =>
            return Err(inventory_app_error("running application activation policy is unavailable")),
        Some("process_missing" | "terminated_initial") => return inventory_gone_or_incomplete(pid, started),
        _ => {}
    }
    let bundle_id = native.bundle.clone().filter(|id| !id.is_empty());
    let raw_path = native.path.clone();
    let path = match &raw_path {
        Some(path) => match std::fs::canonicalize(path) {
            Ok(path) => Some(path),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
            Err(_) => return Err(inventory_app_error("running application bundle path is unavailable")),
        },
        None => None,
    };
    if inventory_process_started(pid).ok() != Some(started) {
        return Err(inventory_app_error("running application identity changed during inventory"));
    }
    if path.is_none() {
        if let Some(id) = &bundle_id {
            if !live.unknown_bundles.contains(id) {
                inventory_account(live, id.len() + 128)?;
                live.unknown_bundles.insert(id.clone());
            }
        } else { live.unidentified = true; }
    }
    if let Some(path) = &path {
        let size = path.as_os_str().len();
        if size > 4096 { return Err(inventory_app_error("running path exceeds limit")); }
        if !live.paths.contains(path) { inventory_account(live, size + 128)?; live.paths.insert(path.clone()); }
    }
    if !live.pids.contains_key(&pid) {
        inventory_account(live, 64 + path.as_ref().map_or(0, |path| path.as_os_str().len()))?;
    }
    if let Some(previous) = live.pids.insert(pid, (started, path.clone())) {
        if previous != (started, path.clone()) { return Err(inventory_app_error("running PID or path changed during inventory")); }
    } else {
        let prohibited_system_ui = inventory_accept_prohibited(&native);
        if let Ok(app) = decision {
            let canonical = path.as_ref().and_then(|path| path.to_str())
                .ok_or_else(|| inventory_app_error("running application bundle path is unavailable"))?.to_owned();
            let kind = inventory_kind(&app);
            let policy = match app.activation_policy {
                ActivationPolicy::Regular => super::ApplicationInventoryActivationPolicy::Regular,
                ActivationPolicy::Accessory => super::ApplicationInventoryActivationPolicy::Accessory,
            };
            inventory_push_live(super::ApplicationInventoryEntry {
                pid, bundle_id: app.bundle_id.unwrap_or_default(), bundle_id_is_path: false, name: app.name,
                path: raw_path.clone().unwrap_or_default(), canonical_path: canonical,
                is_running: true, is_frontmost: false, kind, activation_policy: Some(policy),
            }, live, entries)?;
        } else if prohibited_system_ui {
            let canonical = path.as_ref().and_then(|path| path.to_str())
                .ok_or_else(|| inventory_app_error("system UI bundle path is unavailable"))?.to_owned();
            let name = native.name.clone().filter(|name| !name.trim().is_empty())
                .ok_or_else(|| inventory_app_error("system UI name is unavailable"))?;
            inventory_push_live(super::ApplicationInventoryEntry {
                pid, bundle_id: bundle_id.clone().unwrap_or_default(), bundle_id_is_path: false, name,
                path: raw_path.clone().unwrap_or_default(), canonical_path: canonical,
                is_running: true, is_frontmost: false, kind: super::ApplicationInventoryKind::SystemUi,
                activation_policy: Some(super::ApplicationInventoryActivationPolicy::Prohibited),
            }, live, entries)?;
        }
    }
    Ok(InventoryLivePath::Running { path, bundle_id })
}
fn inventory_suppress(live: &mut InventoryLive, path: &std::path::Path) -> Result<(), EngineError> {
    if !live.suppressed.contains(path) {
        inventory_account(live, path.as_os_str().len() + 128)?;
        live.suppressed.insert(path.to_path_buf());
    }
    Ok(())
}
fn inventory_reconcile_installed(control: &RequestControl, bundle_id: &str, bundle_id_is_path: bool,
    canonical: &std::path::Path, live: &mut InventoryLive,
    entries: &mut Vec<super::ApplicationInventoryEntry>) -> Result<bool, EngineError> {
    if live.unverified_paths.contains(canonical) {
        return Err(inventory_app_error("installed application running identity is unknown"));
    }
    if bundle_id_is_path {
        if live.paths.contains(canonical) { inventory_suppress(live, canonical)?; return Ok(true); }
        if live.unidentified || !live.unknown_bundles.is_empty() {
            return Err(inventory_app_error("installed application running identity is unknown"));
        }
        return Ok(false);
    }
    if live.unknown_bundles.iter().any(|id| id.eq_ignore_ascii_case(bundle_id)) {
        return Err(inventory_app_error("running bundle path is unavailable"));
    }
    for pid in inventory_appkit_bundle(bundle_id, false)? {
        control.check_before_dispatch()?;
        match inventory_live_app(pid, live, entries)? {
            InventoryLivePath::Gone => continue,
            InventoryLivePath::Filtered => return Err(inventory_app_error("running bundle path is unavailable")),
            InventoryLivePath::Running { bundle_id: actual, .. } if actual.as_deref() != Some(bundle_id) =>
                return Err(inventory_app_error("running bundle identity changed during inventory")),
            InventoryLivePath::Running { path: None, .. } => return Err(inventory_app_error("running bundle path is unavailable")),
            InventoryLivePath::Running { path: Some(path), .. } if path == canonical => {
                inventory_suppress(live, canonical)?;
                return Ok(true);
            },
            InventoryLivePath::Running { path: Some(_), .. } => {}
        }
    }
    let found = live.paths.contains(canonical);
    if found { inventory_suppress(live, canonical)?; return Ok(true); }
    if live.unidentified { return Err(inventory_app_error("installed application running identity is unknown")); }
    Ok(false)
}
fn inventory_verify_live(control: &RequestControl, entries: &mut [super::ApplicationInventoryEntry],
                         live: &InventoryLive) -> Result<(), EngineError> {
    // Even protected/filtered apps may suppress a stopped installed row. Confirm that each
    // suppression still has a live process with the same birth identity and canonical path.
    inventory_identity_diagnostic_origin("revalidation");
    for path in &live.suppressed {
        control.check_before_dispatch()?;
        let mut confirmed = false;
        for (pid, (started, recorded)) in &live.pids {
            if recorded.as_deref() != Some(path.as_path()) || inventory_process_started(*pid).ok() != Some(*started) { continue; }
            let Some(now) = inventory_appkit_pid(*pid, false)? else { continue; };
            let actual = now.path.as_ref().and_then(|value| std::fs::canonicalize(value).ok());
            if now.pid == *pid && !now.terminated && actual.as_deref() == Some(path.as_path()) &&
                inventory_process_started(*pid).ok() == Some(*started) { confirmed = true; break; }
        }
        if !confirmed { return Err(inventory_app_error("running application changed before installed inventory completion")); }
    }
    for entry in entries.iter() {
        if !entry.is_running { continue; }
        control.check_before_dispatch()?;
        let started = live.pids.get(&entry.pid).map(|identity| identity.0)
            .ok_or_else(|| inventory_app_error("running application identity is unavailable"))?;
        if inventory_process_started(entry.pid).ok() != Some(started) {
            return Err(inventory_app_error("running application changed before inventory completion"));
        }
        let native = inventory_appkit_pid(entry.pid, false)?
            .filter(|app| !app.terminated && app.pid == entry.pid)
            .ok_or_else(|| inventory_app_error("running application exited before inventory completion"))?;
        let path = native.path.as_ref().ok_or_else(|| inventory_app_error("running application path is unavailable"))?;
        let canonical = std::fs::canonicalize(path)
            .map_err(|_| inventory_app_error("running application path is unavailable"))?;
        let policy = match native.policy {
            0 => Some(super::ApplicationInventoryActivationPolicy::Regular),
            1 => Some(super::ApplicationInventoryActivationPolicy::Accessory),
            2 => Some(super::ApplicationInventoryActivationPolicy::Prohibited),
            _ => None,
        };
        if native.bundle.unwrap_or_default() != entry.bundle_id || canonical.to_str() != Some(entry.canonical_path.as_str()) ||
            policy != entry.activation_policy || inventory_process_started(entry.pid).ok() != Some(started) {
            return Err(inventory_app_error("running application identity changed before inventory completion"));
        }
    }
    control.check_before_dispatch()?;
    let front = match super::app_activation::window_server_frontmost_pid() {
        Some(pid) => Some(pid),
        None => inventory_appkit_workspace(0, false)?.front,
    };
    for entry in entries.iter_mut() { entry.is_frontmost = entry.is_running && Some(entry.pid) == front; }
    Ok(())
}
