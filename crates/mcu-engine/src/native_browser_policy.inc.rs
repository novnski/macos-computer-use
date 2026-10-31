    pub(super) fn browser_blocked_sites() -> Result<Vec<String>, EngineError> {
        let failure = || EngineError::InvalidInput("browser policy settings are unavailable or malformed".into());
        let domain = CFString::new(&settings_domain());
        let key = CFString::new("InterfaceSettings");
        // Refresh cross-process preferences before evaluating a browser command.
        if unsafe { core_foundation_sys::preferences::CFPreferencesAppSynchronize(domain.as_concrete_TypeRef()) } == 0 {
            return Err(failure());
        }
        BLOCK_POLICY.get_or_init(||Mutex::new(BlockPolicyCache::empty())).lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner).read_at=Instant::now().checked_sub(SETTINGS_CACHE_AGE).unwrap_or_else(Instant::now);
        // SAFETY: both strings remain alive; a non-null Copy-rule value is retained below.
        let raw = unsafe { CFPreferencesCopyAppValue(key.as_concrete_TypeRef(), domain.as_concrete_TypeRef()) };
        if raw.is_null() { return Ok(Vec::new()); }
        let value = unsafe { CFType::wrap_under_create_rule(raw.cast()) };
        let settings = value.downcast::<CFDictionary>().ok_or_else(failure)?;
        let settings: CFDictionary<CFString, CFType> = unsafe {
            CFDictionary::wrap_under_get_rule(settings.as_concrete_TypeRef())
        };
        let Some(value) = settings.find(CFString::new("blockedSites")) else { return Ok(Vec::new()); };
        let array = value.downcast::<CFArray>().ok_or_else(failure)?;
        let array: CFArray<CFType> = unsafe { CFArray::wrap_under_get_rule(array.as_concrete_TypeRef()) };
        if array.len() > 1000 { return Err(failure()); }
        array.iter().map(|value| {
            let text = value.downcast::<CFString>().ok_or_else(failure)?.to_string();
            if text.is_empty() || text.len() > 4096 { return Err(failure()); }
            Ok(text)
        }).collect()
    }
