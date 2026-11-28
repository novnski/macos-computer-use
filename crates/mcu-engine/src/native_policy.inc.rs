    pub(super) fn resolve_target(
        target: &AppTarget,
    ) -> Result<RunningApplication, EngineError> {
        let app = resolve_target_candidate(target).map_err(|error| not_running_hint(target, error))?;
        ensure_target_allowed(&app)?;
        Ok(app)
    }

    /// As native/Worker.swift resolve(): a name that matches no running app but names an installed
    /// one says how to start it. The code stays application_not_found; internal callers that
    /// branch on the bare error use resolve_target_candidate.
    fn not_running_hint(target: &AppTarget, error: EngineError) -> EngineError {
        let (EngineError::ApplicationNotFound, AppTarget::Query { query }) = (&error, target) else {
            return error;
        };
        // A running process with this bundle ID (for example a background-only one) is not "not
        // running"; keep the plain refusal rather than a misleading hint.
        if !NSRunningApplication::runningApplicationsWithBundleIdentifier(&NSString::from_str(query))
            .is_empty()
        {
            return error;
        }
        match lifecycle_installed_path(query) {
            Ok(path) => EngineError::Remote {
                code: "application_not_found".into(),
                message: format!(
                    "{query} is installed ({path}) but not running. Start it with macos_start_app, which opens it in the background, then observe."
                ),
                outcome: mcu_protocol::Outcome::Error,
            },
            Err(_) => error,
        }
    }

    /// The fallback names of native/Worker.swift runningApps(matching:): the bundle's file name,
    /// CFBundleDisplayName, CFBundleName and localizedName, compared case-insensitively.
    fn bundle_names_match(candidate: &NSRunningApplication, app: &RunningApplication, query: &str) -> bool {
        let Some(path) = candidate.bundleURL().and_then(|url| url.path()).map(|path| path.to_string()) else {
            return false;
        };
        let path = Path::new(&path);
        if path.extension().is_none_or(|extension| extension != "app") {
            return false;
        }
        let mut names = vec![app.name.clone()];
        names.extend(path.file_stem().map(|name| name.to_string_lossy().into_owned()));
        if let Some(url) = CFURL::from_path(path, true) {
            // SAFETY: url is live for this call, and a non-null result is owned by the wrapper below.
            let raw = unsafe { CFBundleCopyInfoDictionaryForURL(url.as_concrete_TypeRef()) };
            if !raw.is_null() {
                // SAFETY: raw follows the Create rule and is non-null.
                let info: CFDictionary<CFString, CFType> =
                    unsafe { CFDictionary::wrap_under_create_rule(raw) };
                for key in ["CFBundleDisplayName", "CFBundleName"] {
                    names.extend(dictionary_string(&info, &CFString::new(key)));
                }
            }
        }
        let query = query.to_lowercase();
        names.iter().any(|name| name.to_lowercase() == query)
    }

    pub(super) fn resolve_blocker_target(
        target: &AppTarget,
    ) -> Result<RunningApplication, EngineError> {
        let app = resolve_target_candidate(target)?;
        if is_worker(&app) {
            return Err(EngineError::WorkerTarget);
        }
        policy_require_app(&app,None)?;
        Ok(app)
    }

    fn resolve_target_candidate(
        target: &AppTarget,
    ) -> Result<RunningApplication, EngineError> {
        match target {
            AppTarget::Frontmost => super::app_activation::frontmost_pid()
                .and_then(|pid| {
                    system_native_application(pid)
                        .as_deref()
                        .and_then(application)
                })
                .ok_or(EngineError::ApplicationNotFound),
            AppTarget::Pid { pid } => {
                NSRunningApplication::runningApplicationWithProcessIdentifier(*pid)
                    .as_deref()
                    .and_then(application)
                    .filter(|app| app.pid == *pid)
                    .or_else(|| {
                        // The direct lookup can briefly be nil while Workspace still has a
                        // live entry. It is a fallback only; a fresh direct result wins.
                        NSWorkspace::sharedWorkspace()
                            .runningApplications()
                            .iter()
                            .filter_map(|candidate| application(&candidate))
                            .find(|app| app.pid == *pid)
                    })
                    .ok_or(EngineError::ApplicationNotFound)
            }
            AppTarget::Query { query } => {
                let mut matches = query_candidates(query);
                if matches.is_empty() {
                    let mut seen_pids = HashSet::new();
                    for candidate in NSWorkspace::sharedWorkspace().runningApplications().iter() {
                        if let Some(app) = application(&candidate)
                            && bundle_names_match(&candidate, &app, query)
                            && seen_pids.insert(app.pid)
                        {
                            matches.push(app);
                        }
                    }
                }
                match matches.len() {
                    0 => Err(EngineError::ApplicationNotFound),
                    1 => Ok(matches.remove(0)),
                    count => Err(EngineError::ApplicationAmbiguous(count)),
                }
            }
        }
    }

    /// Every running app whose name, bundle ID or bundle path equals the query exactly.
    fn query_candidates(query: &str) -> Vec<RunningApplication> {
        let mut matches = Vec::new();
        let mut seen_pids = HashSet::new();
        let mut include = |candidate: &NSRunningApplication| {
            let Some(app) = application(candidate) else {
                return;
            };
            let matched = app.name.eq_ignore_ascii_case(query)
                || (query.starts_with('/') && candidate.bundleURL().and_then(|url|url.path()).is_some_and(|path|path.to_string()==*query))
                || app
                    .bundle_id
                    .as_deref()
                    .is_some_and(|bundle| bundle.eq_ignore_ascii_case(query));
            if matched && seen_pids.insert(app.pid) {
                matches.push(app);
            }
        };
        // NSWorkspace's long-lived list can miss a newly relaunched process. The
        // exact bundle lookup supplies fresh candidates; the workspace list still
        // covers app-name queries and case-insensitive matching.
        let bundle = NSString::from_str(query);
        for candidate in
            NSRunningApplication::runningApplicationsWithBundleIdentifier(&bundle).iter()
        {
            include(&candidate);
        }
        for candidate in NSWorkspace::sharedWorkspace().runningApplications().iter() {
            include(&candidate);
        }
        matches
    }

    /// An isolated browser runs headless, so AppKit never lists it. Only the browser host it
    /// launched asks for this. The process must be alive, this user's, and the main executable of
    /// an app bundle, and every target policy check still applies.
    pub(super) fn resolve_headless_browser(pid: i32) -> Result<RunningApplication, EngineError> {
        // SAFETY: kill(pid, 0) sends no signal. It succeeds only for a live process of this user.
        if pid <= 0 || unsafe { libc::kill(pid, 0) } != 0 {
            return Err(EngineError::ApplicationNotFound);
        }
        let executable = executable_path(pid).ok_or(EngineError::ApplicationNotFound)?;
        let bundle = Path::new(&executable)
            .ancestors()
            .nth(3)
            .filter(|bundle| bundle.extension().is_some_and(|extension| extension == "app"))
            .ok_or(EngineError::ApplicationNotFound)?;
        let url = CFURL::from_path(bundle, true).ok_or(EngineError::ApplicationNotFound)?;
        // SAFETY: url is live for this call, and a non-null result is owned by the wrapper below.
        let raw = unsafe { CFBundleCopyInfoDictionaryForURL(url.as_concrete_TypeRef()) };
        if raw.is_null() {
            return Err(EngineError::ApplicationNotFound);
        }
        // SAFETY: raw follows the Create rule and is non-null.
        let info: CFDictionary<CFString, CFType> =
            unsafe { CFDictionary::wrap_under_create_rule(raw) };
        let bundle_id = dictionary_string(&info, &CFString::new("CFBundleIdentifier"))
            .ok_or(EngineError::ApplicationNotFound)?;
        let app = RunningApplication {
            pid,
            name: bundle
                .file_stem()
                .map(|name| name.to_string_lossy().into_owned())
                .ok_or(EngineError::ApplicationNotFound)?,
            bundle_id: Some(bundle_id),
            active: false,
            activation_policy: ActivationPolicy::Accessory,
        };
        ensure_target_allowed(&app)?;
        Ok(app)
    }

    fn ensure_target_allowed(app: &RunningApplication) -> Result<(), EngineError> {
        ensure_target_unprotected(app)?;
        policy_require_app(app,None)?;
        Ok(())
    }

    fn ensure_target_unprotected(app: &RunningApplication) -> Result<(), EngineError> {
        if is_worker(app) {
            return Err(EngineError::WorkerTarget);
        }
        if let Some(kind) = protected_kind(app) {
            // Still refused; a visible Automation prompt is named so the agent asks the user to
            // answer it (docs/features/tool-loop.md, section 9).
            if let Some(prompt) = protected_owner_prompt(app) {
                return Err(EngineError::Structured {
                    code: "automation_prompt_pending".into(),
                    message: "macOS is asking the user whether macOS Computer Use Scripts may control an app. Ask the user to answer its protected Automation prompt; nothing was read or sent.".into(),
                    details: serde_json::json!({"automationPrompt": prompt, "outcome": "refused", "replay": false}),
                });
            }
            return Err(EngineError::ProtectedTarget(kind));
        }
        Ok(())
    }

    fn ensure_retained_target_allowed(app: &RunningApplication, native: &NSRunningApplication) -> Result<(), EngineError> {
        ensure_target_unprotected(app)?;
        policy_require_app(app,Some(native))?;
        Ok(())
    }

    fn is_worker(app: &RunningApplication) -> bool {
        app.pid == i32::try_from(std::process::id()).unwrap_or(-1)
    }

    fn is_settings_app(app: &RunningApplication) -> bool {
        crate::settings_bundle(app.bundle_id.as_deref())
    }

    pub(super) fn is_system_ui_surface(app: &RunningApplication) -> bool {
        matches!(
            app.bundle_id.as_deref(),
            Some(
                "com.apple.controlcenter"
                    | "com.apple.systemuiserver"
                    | "com.apple.notificationcenterui"
                    | "com.apple.dock"
                    | "com.apple.WindowManager"
                    | "com.apple.Spotlight"
                    | "com.apple.MenuBarAgent"
                    | "com.apple.TextInputMenuAgent"
            )
        )
    }

    fn protected_kind(app: &RunningApplication) -> Option<String> {
        if let Some(bundle) = app.bundle_id.as_deref() {
            if let Some((_, kind)) = PROTECTED_BUNDLES.iter().find(|(id, _)| *id == bundle) {
                return Some((*kind).to_string());
            }
            if std::env::var("MACOS_COMPUTER_USE_EXTRA_PROTECTED_BUNDLE_IDS")
                .ok()
                .is_some_and(|value| {
                    value
                        .split(',')
                        .map(str::trim)
                        .any(|candidate| !candidate.is_empty() && candidate == bundle)
                })
            {
                return Some("system_security".to_string());
            }
        }
        let executable = executable_name(app.pid)?;
        let bundle = PROTECTED_EXECUTABLES
            .iter()
            .find_map(|(name, bundle)| (*name == executable).then_some(*bundle))?;
        PROTECTED_BUNDLES
            .iter()
            .find_map(|(id, kind)| (*id == bundle).then_some((*kind).to_string()))
    }

    fn executable_name(pid: i32) -> Option<String> {
        let path = executable_path(pid)?;
        Path::new(&path)
            .file_name()
            .and_then(|value| value.to_str())
            .map(ToOwned::to_owned)
    }

    fn executable_path(pid: i32) -> Option<String> {
        let mut buffer = [0_u8; 4_096];
        // SAFETY: `buffer` is valid writable storage and proc_pidpath writes at most its length.
        let written = unsafe {
            libc::proc_pidpath(
                pid,
                buffer.as_mut_ptr().cast::<c_void>(),
                u32::try_from(buffer.len()).ok()?,
            )
        };
        let written = usize::try_from(written).ok()?;
        let bytes = buffer.get(..written)?;
        let end = bytes
            .iter()
            .position(|byte| *byte == 0)
            .unwrap_or(bytes.len());
        std::str::from_utf8(bytes.get(..end)?)
            .ok()
            .map(ToOwned::to_owned)
    }

    pub(super) fn target_key(app: &RunningApplication) -> Option<String> {
        app.bundle_id
            .clone()
            .or_else(|| executable_path(app.pid).map(|path| format!("path:{path}")))
    }

    // This path never rediscovers a PID. Missing category is valid; unavailable/invalid metadata
    // is distinct so an enabled category policy cannot silently become an allow decision.
    fn retained_application_category(native: &NSRunningApplication) -> Result<Option<String>, ()> {
        use std::io::Read;
        use core_foundation::{data::CFData, propertylist};
        let path = native.bundleURL().and_then(|url| url.path()).ok_or(())?.to_string();
        let file = std::fs::File::open(Path::new(&path).join("Contents/Info.plist")).map_err(|_| ())?;
        if !file.metadata().map_err(|_| ())?.is_file() { return Err(()); }
        let mut bytes = Vec::new();
        file.take(1_048_577).read_to_end(&mut bytes).map_err(|_| ())?;
        if bytes.len() > 1_048_576 { return Err(()); }
        let (raw, _) = propertylist::create_with_data(CFData::from_buffer(&bytes), propertylist::kCFPropertyListImmutable)
            .map_err(|_| ())?;
        // SAFETY: create_with_data returns a retained CF property list object.
        let value = unsafe { CFType::wrap_under_create_rule(raw) };
        let info = value.downcast::<CFDictionary>().ok_or(())?;
        // SAFETY: property-list dictionary keys are strings and values are CF property lists.
        let info: CFDictionary<CFString, CFType> = unsafe { CFDictionary::wrap_under_get_rule(info.as_concrete_TypeRef()) };
        match info.find(CFString::new("LSApplicationCategoryType")) {
            None => Ok(None),
            Some(value) => {
                let category = value.downcast::<CFString>().ok_or(())?;
                if category.char_len() > 255 { return Err(()); }
                Ok(Some(category.to_string()))
            },
        }
    }

    pub(super) fn settings_domain() -> String {
        std::env::var("MACOS_COMPUTER_USE_MIGRATION_SETTINGS_DOMAIN")
            .ok()
            .filter(|value| {
                !value.is_empty()
                    && value.len() <= 255
                    && value.bytes().all(|byte| {
                        byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'-' | b'_')
                    })
            })
            .unwrap_or_else(|| if std::env::var("MACOS_COMPUTER_USE_E2E_VM").as_deref()==Ok("1"){format!("{DEFAULT_SETTINGS_DOMAIN}.e2e")}else{DEFAULT_SETTINGS_DOMAIN.to_string()})
    }
