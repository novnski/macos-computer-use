// This passive inventory owns no app or input authority. A dedicated bounded pool limits
// abandoned filesystem/AppKit reads without consuming the native AX reader admission slots.
pub(super) fn application_inventory(
    control: &RequestControl,
    probe: Option<super::ApplicationInventoryProbe>,
) -> Result<super::ApplicationInventory, EngineError> {
    if let Some(probe) = &probe {
        if probe.pid <= 0 || probe.bundle_id.is_empty() || probe.bundle_id.len() > 512 || probe.hold_ms > 3_000 {
            return Err(EngineError::InvalidInput("invalid application inventory probe".into()));
        }
        if super::private_engine_configuration()?.is_none() {
            return Err(EngineError::InvalidInput(
                "application inventory probes require a verified private VM engine".into(),
            ));
        }
    }
    let diagnostic_enabled = probe.is_some();
    inventory_passive_read(control, move |control| {
        let _identity_diagnostic = InventoryIdentityDiagnosticScope::new(diagnostic_enabled);
        collect_application_inventory(control, probe)
    })
}

fn inventory_decision(app: &InventoryApp) -> Result<RunningApplication, &'static str> {
    if app.terminated { return Err("terminated_initial"); }
    let pid = app.pid;
    if pid <= 0 { return Err("invalid_pid"); }
    if process_missing(pid) { return Err("process_missing"); }
    // Protected/worker exclusion uses actual PID and bundle before requiring display metadata.
    let candidate = RunningApplication { pid, name: String::new(), bundle_id: app.bundle.clone(),
        active: app.active, activation_policy: ActivationPolicy::Accessory };
    if protected_kind(&candidate).is_some() { return Err("protected"); }
    if is_worker(&candidate) { return Err("worker"); }
    let activation_policy = match app.policy {
        0 => ActivationPolicy::Regular,
        1 => ActivationPolicy::Accessory,
        _ => return Err("unsupported_activation_policy"),
    };
    let name = app.name.as_ref().ok_or("name_unavailable")?;
    if name.trim().is_empty() { return Err("empty_name"); }
    Ok(RunningApplication { pid, name: name.clone(), bundle_id: app.bundle.clone(),
        active: app.active, activation_policy })
}
fn inventory_diagnostic_decision(app: &InventoryApp) -> super::ApplicationInventoryDecision {
    let decision = inventory_decision(app);
    let system_ui = inventory_accept_prohibited(app);
    super::ApplicationInventoryDecision { pid: app.pid, accepted: decision.is_ok() || system_ui,
        reason: if system_ui { "accepted_system_ui" } else { decision.as_ref().err().copied().unwrap_or("accepted") }.into() }
}

fn inventory_kind(app: &RunningApplication) -> super::ApplicationInventoryKind {
    if is_system_ui_surface(app) {
        super::ApplicationInventoryKind::SystemUi
    } else if app.activation_policy == ActivationPolicy::Accessory {
        super::ApplicationInventoryKind::Accessory
    } else {
        super::ApplicationInventoryKind::Regular
    }
}

fn inventory_app_error(message: &'static str) -> EngineError {
    EngineError::ApplicationDiscovery(message.into())
}

#[link(name = "CoreFoundation", kind = "framework")]
unsafe extern "C" {
    fn CFURLCopyResourcePropertyForKey(
        url: core_foundation_sys::url::CFURLRef,
        key: core_foundation_sys::string::CFStringRef,
        value: *mut std::ffi::c_void,
        error: *mut core_foundation_sys::error::CFErrorRef,
    ) -> core_foundation_sys::base::Boolean;
}

fn inventory_is_hidden(path: &std::path::Path) -> Result<bool, EngineError> {
    let url = CFURL::from_path(path, true)
        .ok_or_else(|| inventory_app_error("installed application path is invalid"))?;
    let mut value: core_foundation_sys::base::CFTypeRef = std::ptr::null();
    // SAFETY: URL/key and the out pointer remain valid through this public CoreFoundation call.
    // The Copy result is retained and is released by CFType's create-rule wrapper below.
    let copied = unsafe {
        CFURLCopyResourcePropertyForKey(
            url.as_concrete_TypeRef(),
            core_foundation_sys::url::kCFURLIsHiddenKey,
            (&mut value as *mut core_foundation_sys::base::CFTypeRef).cast(),
            std::ptr::null_mut(),
        )
    };
    if copied == 0 || value.is_null() {
        return Err(inventory_app_error("installed application visibility is unavailable"));
    }
    let value = unsafe { CFType::wrap_under_create_rule(value) };
    value.downcast::<CFBoolean>().map(bool::from)
        .ok_or_else(|| inventory_app_error("installed application visibility is invalid"))
}

include!("native_app_inventory_worker.inc.rs");
include!("native_app_inventory_boundary.inc.rs");
include!("native_app_inventory_live.inc.rs");

fn inventory_installed_metadata(
    path: &std::path::Path,
) -> Result<Option<(String, String, bool, bool)>, EngineError> {
    use core_foundation::{data::CFData, propertylist};
    use std::io::Read;
    let info_path = path.join("Contents/Info.plist");
    let file = std::fs::File::open(&info_path).map_err(|error| {
        if error.kind() == std::io::ErrorKind::NotFound {
            inventory_app_error("installed application metadata is absent")
        } else { inventory_app_error("installed application metadata is unavailable") }
    })?;
    if !file.metadata().map_err(|_| inventory_app_error("installed application metadata is unavailable"))?.is_file() {
        return Err(inventory_app_error("installed application metadata is not a regular file"));
    }
    let mut bytes = Vec::new();
    file.take(1_048_577).read_to_end(&mut bytes)
        .map_err(|_| inventory_app_error("installed application metadata is unavailable"))?;
    if bytes.len() > 1_048_576 { return Err(inventory_app_error("installed application metadata is too large")); }
    let (raw, _) = propertylist::create_with_data(CFData::from_buffer(&bytes), propertylist::kCFPropertyListImmutable)
        .map_err(|_| inventory_app_error("installed application metadata cannot be decoded"))?;
    let value = unsafe { CFType::wrap_under_create_rule(raw) };
    let dictionary = value.downcast::<CFDictionary>()
        .ok_or_else(|| inventory_app_error("installed application metadata is not a dictionary"))?;
    let info: CFDictionary<CFString, CFType> = unsafe { CFDictionary::wrap_under_get_rule(dictionary.as_concrete_TypeRef()) };
    let string = |key: &str, max: isize| -> Result<Option<String>, EngineError> {
        let Some(value) = info.find(CFString::new(key)) else { return Ok(None); };
        let value = value.downcast::<CFString>().ok_or_else(|| inventory_app_error("installed application metadata has an invalid string"))?;
        if value.char_len() > max { return Err(inventory_app_error("installed application metadata string is too large")); }
        let value = value.to_string();
        if value.is_empty() { return Err(inventory_app_error("installed application metadata string is empty")); }
        Ok(Some(value))
    };
    let (bundle, bundle_id_is_path) = match string("CFBundleIdentifier", 512)? {
        Some(id) => (id, false),
        None => (path.to_str().ok_or_else(|| inventory_app_error("installed application path is not UTF-8"))?.to_owned(), true),
    };
    let name = match string("CFBundleDisplayName", 1024)?.or(string("CFBundleName", 1024)?) {
        Some(name) => name,
        None => path.file_stem().and_then(|stem| stem.to_str()).filter(|stem| stem.len() <= 4096)
            .ok_or_else(|| inventory_app_error("installed application name is unavailable"))?.to_owned(),
    };
    let accessory = match info.find(CFString::new("LSUIElement")) {
        None => false,
        Some(value) => {
            if let Some(value) = value.downcast::<CFBoolean>() { bool::from(value) }
            else if let Some(value) = value.downcast::<CFNumber>() {
                match value.to_i64() { Some(0) => false, Some(1) => true,
                    _ => return Err(inventory_app_error("installed application activation metadata is invalid")) }
            } else if let Some(value) = value.downcast::<CFString>() {
                match value.to_string().as_str() { "0" => false, "1" => true,
                    _ => return Err(inventory_app_error("installed application activation metadata is invalid")) }
            } else { return Err(inventory_app_error("installed application activation metadata is invalid")); }
        }
    };
    if PROTECTED_BUNDLES.iter().any(|(id, _)| *id == bundle)
        || std::env::var("MACOS_COMPUTER_USE_EXTRA_PROTECTED_BUNDLE_IDS").ok()
            .is_some_and(|ids| ids.split(',').map(str::trim).any(|id| !id.is_empty() && id == bundle))
        || string("CFBundleExecutable", 512)?.is_some_and(|executable| PROTECTED_EXECUTABLES.iter().any(|(name, _)| *name == executable))
    { return Ok(None); }
    Ok(Some((bundle, name, accessory, bundle_id_is_path)))
}

fn collect_application_inventory(
    control: &RequestControl,
    probe: Option<super::ApplicationInventoryProbe>,
) -> Result<super::ApplicationInventory, EngineError> {
    use super::{ApplicationInventoryDiagnostic, ApplicationInventoryEntry, ApplicationInventoryKind};
    const MAX_APPS: usize = 4096;
    const MAX_DIAGNOSTIC_MATCHES: usize = 64;
    if let Some(probe) = &probe {
        // Private-VM-only E2E pressure hook, bounded and cancellation-aware. It holds only an
        // inventory slot so the concurrent native AX read can prove the pools are isolated.
        let until = Instant::now() + Duration::from_millis(u64::from(probe.hold_ms));
        while Instant::now() < until {
            control.check_before_dispatch()?;
            std::thread::sleep(Duration::from_millis(10).min(until.saturating_duration_since(Instant::now())));
        }
    }
    control.check_before_dispatch()?;
    use super::ApplicationInventoryExceptionPhase as ExceptionPhase;
    let phase = probe.as_ref().and_then(|probe| probe.exception_phase);
    let requested = probe.as_ref().map(|probe| probe.pid).unwrap_or(0);
    let workspace = inventory_appkit_workspace(requested, phase == Some(ExceptionPhase::Workspace))?;
    if let Some(probe) = &probe {
        if phase == Some(ExceptionPhase::Pid) { let _ = inventory_appkit_pid(probe.pid, true)?; }
        if phase == Some(ExceptionPhase::Bundle) { let _ = inventory_appkit_bundle(&probe.bundle_id, true)?; }
    }
    let diagnostic_requested = probe.is_some();
    let mut entries = Vec::new();
    let mut live = InventoryLive { pids: HashMap::new(), paths: HashSet::new(), suppressed: HashSet::new(), unknown_bundles: HashSet::new(), unverified_paths: HashSet::new(), unidentified: false, retained_bytes: 0 };
    let raw_match_count = workspace.raw_count;
    let raw_matches = workspace.raw.as_ref().map(inventory_diagnostic_decision).into_iter().collect();
    inventory_identity_diagnostic_origin("workspace");
    for pid in workspace.pids {
        control.check_before_dispatch()?;
        let _ = inventory_live_app(pid, &mut live, &mut entries)?;
        if entries.len() > MAX_APPS { return Err(inventory_app_error("application inventory exceeded its limit")); }
    }
    // Workspace may lag. Independently resolve system PIDs into actual user applications.
    inventory_identity_diagnostic_origin("census_only");
    for pid in inventory_process_ids(control)? {
        control.check_before_dispatch()?;
        if live.pids.contains_key(&pid) { continue; }
        if inventory_appkit_pid(pid, false)?.is_some() {
            let _ = inventory_live_app(pid, &mut live, &mut entries)?;
        }
        if entries.len() > MAX_APPS { return Err(inventory_app_error("application inventory exceeded its limit")); }
    }
    entries.sort_by(|left, right| left.name.to_ascii_lowercase().cmp(&right.name.to_ascii_lowercase()).then_with(|| left.pid.cmp(&right.pid)));
    let diagnostic = if let Some(probe) = probe {
        let direct_pid = inventory_appkit_pid(probe.pid, false)?.as_ref().map(inventory_diagnostic_decision);
        let matches = inventory_appkit_bundle(&probe.bundle_id, false)?;
        let bundle_match_count = matches.len();
        let bundle_match_pids = matches.into_iter().take(MAX_DIAGNOSTIC_MATCHES).collect();
        let process_mode = if std::env::args().any(|arg| arg == "--engine-host") { "engine_host" } else { "non_engine_host" };
        Some(ApplicationInventoryDiagnostic { requested: probe, process_mode: process_mode.into(), raw_workspace_match_count: raw_match_count, raw_workspace_matches: raw_matches, direct_pid, bundle_match_count, bundle_match_pids })
    } else { None };

    if diagnostic_requested {
        // Diagnostics report the raw Workspace evidence alongside the reconciled live inventory.
        inventory_verify_live(control, &mut entries, &live)?;
        return finish_application_inventory(entries, diagnostic);
    }

    let mut bases = vec![
        std::path::PathBuf::from("/Applications"),
        std::path::PathBuf::from("/Applications/Utilities"),
        std::path::PathBuf::from("/System/Applications"),
        std::path::PathBuf::from("/System/Applications/Utilities"),
        std::path::PathBuf::from("/System/Volumes/Preboot/Cryptexes/App/System/Applications"),
    ];
    let home = std::env::var_os("HOME").ok_or_else(|| inventory_app_error("home directory is unavailable"))?;
    bases.push(std::path::PathBuf::from(home).join("Applications"));
    let mut seen = HashSet::new();
    let mut installed = Vec::new();
    let mut scanned = 0usize;
    for base in bases {
        control.check_before_dispatch()?;
        let directory = match std::fs::read_dir(&base) {
            Ok(directory) => directory,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
            Err(_) => return Err(inventory_app_error("application directory is unavailable")),
        };
        for entry in directory {
            control.check_before_dispatch()?;
            let entry = entry.map_err(|_| inventory_app_error("application directory is incomplete"))?;
            if entry.file_name().to_string_lossy().starts_with('.') {
                continue;
            }
            let path = entry.path();
            if path.extension().is_none_or(|ext| ext != "app") {
                continue;
            }
            let canonical = match std::fs::canonicalize(&path) {
                Ok(canonical) => canonical,
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
                Err(_) => return Err(inventory_app_error("installed application path is unavailable")),
            };
            if inventory_is_hidden(&path)? {
                continue;
            }
            scanned += 1;
            if scanned > MAX_APPS {
                return Err(inventory_app_error("installed application inventory exceeded its limit"));
            }
            let metadata = std::fs::metadata(&canonical)
                .map_err(|_| inventory_app_error("installed application metadata is unavailable"))?;
            if !metadata.is_dir() || seen.contains(&canonical) { continue; }
            if live.paths.contains(&canonical) {
                inventory_suppress(&mut live, &canonical)?;
                continue;
            }
            let path_bytes = canonical.as_os_str().len();
            if path_bytes > 4096 { return Err(inventory_app_error("installed path exceeds limit")); }
            inventory_account(&mut live, path_bytes + 128)?;
            seen.insert(canonical.clone());
            let Some((bundle_id, name, accessory, bundle_id_is_path)) = inventory_installed_metadata(&canonical)? else {
                continue;
            };
            if inventory_reconcile_installed(control, &bundle_id, bundle_id_is_path, &canonical, &mut live, &mut entries)? {
                continue;
            }
            let path = canonical.to_str().ok_or_else(|| inventory_app_error("installed application path is not UTF-8"))?.to_owned();
            if entries.len() + installed.len() >= MAX_APPS {
                return Err(inventory_app_error("application inventory exceeded its limit"));
            }
            inventory_push_live(ApplicationInventoryEntry {
                pid: 0, bundle_id, bundle_id_is_path, name, path: path.clone(), canonical_path: path,
                is_running: false, is_frontmost: false,
                kind: if accessory { ApplicationInventoryKind::Accessory } else { ApplicationInventoryKind::Regular },
                activation_policy: None,
            }, &mut live, &mut installed)?;
        }
    }
    control.check_before_dispatch()?;
    // A live app may have appeared while other directories were read. Recheck every stopped
    // candidate before reporting it; never promote an uncertain match to a guessed live row.
    for candidate in &installed {
        control.check_before_dispatch()?;
        let canonical = std::path::Path::new(&candidate.canonical_path);
        if inventory_reconcile_installed(control, &candidate.bundle_id, candidate.bundle_id_is_path, canonical, &mut live, &mut entries)? {
            return Err(inventory_app_error("application status changed before inventory completion"));
        }
    }
    if entries.len() + installed.len() > MAX_APPS {
        return Err(inventory_app_error("application inventory exceeded its limit"));
    }
    inventory_verify_live(control, &mut entries, &live)?;
    installed.sort_by(|left, right| left.path.cmp(&right.path));
    entries.extend(installed);
    finish_application_inventory(entries, diagnostic)
}

fn finish_application_inventory(
    entries: Vec<super::ApplicationInventoryEntry>,
    diagnostic: Option<super::ApplicationInventoryDiagnostic>,
) -> Result<super::ApplicationInventory, EngineError> {
    let inventory = super::ApplicationInventory { entries, diagnostic };
    let encoded = serde_json::to_vec(&inventory).map_err(|_| inventory_app_error("application inventory cannot be encoded"))?;
    if encoded.len() > 8 * 1024 * 1024 {
        return Err(inventory_app_error("application inventory exceeded its output limit"));
    }
    Ok(inventory)
}
