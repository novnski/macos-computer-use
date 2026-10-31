    pub(super) fn resolve_target(
        target: &AppTarget,
    ) -> Result<RunningApplication, EngineError> {
        let app = resolve_target_candidate(target)?;
        ensure_target_allowed(&app)?;
        Ok(app)
    }

    pub(super) fn resolve_blocker_target(
        target: &AppTarget,
    ) -> Result<RunningApplication, EngineError> {
        let app = resolve_target_candidate(target)?;
        if is_worker(&app) {
            return Err(EngineError::WorkerTarget);
        }
        if BLOCK_POLICY
            .get_or_init(|| Mutex::new(BlockPolicyCache::empty()))
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .blocks(&app)
        {
            return Err(EngineError::UserBlocked);
        }
        Ok(app)
    }

    fn resolve_target_candidate(
        target: &AppTarget,
    ) -> Result<RunningApplication, EngineError> {
        match target {
            AppTarget::Frontmost => NSWorkspace::sharedWorkspace()
                .frontmostApplication()
                .as_deref()
                .and_then(application)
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
                match matches.len() {
                    0 => Err(EngineError::ApplicationNotFound),
                    1 => Ok(matches.remove(0)),
                    count => Err(EngineError::ApplicationAmbiguous(count)),
                }
            }
        }
    }

    fn ensure_target_allowed(app: &RunningApplication) -> Result<(), EngineError> {
        ensure_target_unprotected(app)?;
        if BLOCK_POLICY
            .get_or_init(|| Mutex::new(BlockPolicyCache::empty()))
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .blocks(app)
        {
            return Err(EngineError::UserBlocked);
        }
        Ok(())
    }

    fn ensure_target_unprotected(app: &RunningApplication) -> Result<(), EngineError> {
        if is_worker(app) {
            return Err(EngineError::WorkerTarget);
        }
        if let Some(kind) = protected_kind(app) {
            return Err(EngineError::ProtectedTarget(kind));
        }
        Ok(())
    }

    fn ensure_retained_target_allowed(app: &RunningApplication, native: &NSRunningApplication) -> Result<(), EngineError> {
        ensure_target_unprotected(app)?;
        if BLOCK_POLICY
            .get_or_init(|| Mutex::new(BlockPolicyCache::empty()))
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .blocks_retained(app, native)
        {
            return Err(EngineError::UserBlocked);
        }
        Ok(())
    }

    fn is_worker(app: &RunningApplication) -> bool {
        app.pid == i32::try_from(std::process::id()).unwrap_or(-1)
    }

    fn is_settings_app(app: &RunningApplication) -> bool {
        let Some(bundle) = app.bundle_id.as_deref() else {
            return false;
        };
        bundle == "com.apple.systempreferences"
            || std::env::var("MACOS_COMPUTER_USE_EXTRA_SETTINGS_BUNDLE_IDS")
                .ok()
                .is_some_and(|value| {
                    value
                        .split(',')
                        .map(str::trim)
                        .any(|candidate| !candidate.is_empty() && candidate == bundle)
                })
    }

    fn is_system_ui_surface(app: &RunningApplication) -> bool {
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

    fn application_category(app: &RunningApplication) -> Option<String> {
        let native = NSRunningApplication::runningApplicationWithProcessIdentifier(app.pid)?;
        let path = native.bundleURL()?.path()?.to_string();
        let url = CFURL::from_path(path, true)?;
        // SAFETY: `url` stays alive for the call. The Copy-rule result is null or retained.
        let raw = unsafe { CFBundleCopyInfoDictionaryForURL(url.as_concrete_TypeRef()) };
        if raw.is_null() {
            return None;
        }
        // SAFETY: CFBundleCopyInfoDictionaryForURL returns a retained property-list dictionary.
        let info: CFDictionary<CFString, CFType> =
            unsafe { CFDictionary::wrap_under_create_rule(raw) };
        info.find(CFString::new("LSApplicationCategoryType"))
            .and_then(|value| value.downcast::<CFString>())
            .map(|value| value.to_string())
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

    fn read_block_policy(domain: &str) -> BlockPolicyValues {
        let key = CFString::new("InterfaceSettings");
        let application = CFString::new(domain);
        // SAFETY: both CFStrings remain alive for the call. The Copy-rule result is null or retained.
        let raw = unsafe {
            CFPreferencesCopyAppValue(key.as_concrete_TypeRef(), application.as_concrete_TypeRef())
        };
        if raw.is_null() {
            return BlockPolicyValues::default();
        }
        // SAFETY: CFPreferencesCopyAppValue returns a retained CF property list object.
        let value = unsafe { CFType::wrap_under_create_rule(raw.cast()) };
        let Some(settings) = value.downcast::<CFDictionary>() else {
            return BlockPolicyValues::default();
        };
        // SAFETY: this retains the same dictionary while assigning its property-list key/value
        // types; CFPreferences dictionaries contain CFString keys and CFType values.
        let settings: CFDictionary<CFString, CFType> =
            unsafe { CFDictionary::wrap_under_get_rule(settings.as_concrete_TypeRef()) };
        let blocked_apps = settings
            .find(CFString::new("blockedApps"))
            .and_then(|value| value.downcast::<CFArray>())
            .map(|blocked| {
                // SAFETY: InterfaceSettings.blockedApps is a property-list array of dictionaries.
                unsafe { CFArray::<CFType>::wrap_under_get_rule(blocked.as_concrete_TypeRef()) }
            })
            .map(|blocked| {
                let row_key = CFString::new("key");
                blocked
                    .iter()
                    .take(500)
                    .filter_map(|value| value.downcast::<CFDictionary>())
                    .map(|row| {
                        // SAFETY: blockedApps entries are property-list dictionaries.
                        unsafe {
                            CFDictionary::<CFString, CFType>::wrap_under_get_rule(
                                row.as_concrete_TypeRef(),
                            )
                        }
                    })
                    .filter_map(|row| {
                        row.find(&row_key)
                            .and_then(|value| value.downcast::<CFString>())
                            .map(|value| value.to_string())
                    })
                    .filter(|value| !value.is_empty() && value.len() <= 4_096)
                    .collect()
            })
            .unwrap_or_default();
        BlockPolicyValues {
            blocked_apps,
            block_password_managers: setting_bool(&settings, "blockPasswordManagers"),
            block_finance: setting_bool(&settings, "blockFinance"),
            block_developer_tools: setting_bool(&settings, "blockDeveloperTools"),
        }
    }

    fn setting_bool(settings: &CFDictionary<CFString, CFType>, key: &str) -> bool {
        settings
            .find(CFString::new(key))
            .and_then(|value| value.downcast::<CFBoolean>())
            .is_some_and(bool::from)
    }
