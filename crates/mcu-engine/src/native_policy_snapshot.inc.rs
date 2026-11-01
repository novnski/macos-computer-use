#[derive(Clone, Default, PartialEq, Eq)]
struct BlockPolicyValues {
    blocked_apps: HashSet<String>,
    blocked_sites: Vec<String>,
    block_password_managers: bool,
    block_finance: bool,
    block_developer_tools: bool,
}
impl BlockPolicyValues {
    fn blocks_known(&self, app: &RunningApplication) -> bool {
        if target_key(app).is_some_and(|key| self.blocked_apps.contains(&key)) {
            return true;
        }
        let Some(bundle) = app.bundle_id.as_deref() else {
            return false;
        };
        (self.block_password_managers && PASSWORD_MANAGERS.contains(&bundle))
            || (self.block_finance && FINANCE_APPS.contains(&bundle))
            || (self.block_developer_tools
                && (DEVELOPER_APPS.contains(&bundle) || bundle.starts_with("com.jetbrains.")))
    }
    fn blocks_category(&self, category: Option<&str>) -> bool {
        match category {
            Some("public.app-category.finance") => self.block_finance,
            Some("public.app-category.developer-tools") => self.block_developer_tools,
            _ => false,
        }
    }
}
fn policy_failure(code: &str, message: &str) -> EngineError {
    super::perception::error(code, message)
}
fn read_block_policy(domain: &str) -> Result<BlockPolicyValues, EngineError> {
    POLICY_PREFERENCE_READS.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let application = CFString::new(domain);
    let key = CFString::new("InterfaceSettings");
    let failure = || {
        policy_failure(
            "policy_unavailable",
            "App/site policy preferences are unavailable or malformed; nothing was sent",
        )
    };
    if unsafe {
        core_foundation_sys::preferences::CFPreferencesAppSynchronize(
            application.as_concrete_TypeRef(),
        )
    } == 0
    {
        return Err(failure());
    }
    let raw = unsafe {
        CFPreferencesCopyAppValue(key.as_concrete_TypeRef(), application.as_concrete_TypeRef())
    };
    if raw.is_null() {
        return Ok(BlockPolicyValues::default());
    }
    let value = unsafe { CFType::wrap_under_create_rule(raw.cast()) };
    let settings = value.downcast::<CFDictionary>().ok_or_else(failure)?;
    let settings: CFDictionary<CFString, CFType> =
        unsafe { CFDictionary::wrap_under_get_rule(settings.as_concrete_TypeRef()) };
    let boolean = |key: &str| -> Result<bool, EngineError> {
        match settings.find(CFString::new(key)) {
            None => Ok(false),
            Some(value) => value
                .downcast::<CFBoolean>()
                .map(bool::from)
                .ok_or_else(failure),
        }
    };
    let mut result = BlockPolicyValues {
        block_password_managers: boolean("blockPasswordManagers")?,
        block_finance: boolean("blockFinance")?,
        block_developer_tools: boolean("blockDeveloperTools")?,
        ..Default::default()
    };
    if let Some(value) = settings.find(CFString::new("blockedApps")) {
        let array = value.downcast::<CFArray>().ok_or_else(failure)?;
        let array: CFArray<CFType> =
            unsafe { CFArray::wrap_under_get_rule(array.as_concrete_TypeRef()) };
        if array.len() > 500 {
            return Err(failure());
        }
        for value in array.iter() {
            let row = value.downcast::<CFDictionary>().ok_or_else(failure)?;
            let row: CFDictionary<CFString, CFType> =
                unsafe { CFDictionary::wrap_under_get_rule(row.as_concrete_TypeRef()) };
            let text = row
                .find(CFString::new("key"))
                .and_then(|value| value.downcast::<CFString>())
                .ok_or_else(failure)?
                .to_string();
            if text.is_empty() || text.len() > 4096 || text.contains('\0') {
                return Err(failure());
            }
            result.blocked_apps.insert(text);
        }
    }
    if let Some(value) = settings.find(CFString::new("blockedSites")) {
        let array = value.downcast::<CFArray>().ok_or_else(failure)?;
        let array: CFArray<CFType> =
            unsafe { CFArray::wrap_under_get_rule(array.as_concrete_TypeRef()) };
        if array.len() > 1000 {
            return Err(failure());
        }
        for value in array.iter() {
            let text = value
                .downcast::<CFString>()
                .ok_or_else(failure)?
                .to_string();
            if text.is_empty() || text.len() > 4096 || text.contains('\0') {
                return Err(failure());
            }
            result.blocked_sites.push(text);
        }
    }
    Ok(result)
}
struct BlockPolicyCache {
    domain: String,
    generation: u64,
    read_at: Option<Instant>,
    values: Option<std::sync::Arc<BlockPolicyValues>>,
}
impl BlockPolicyCache {
    fn empty() -> Self {
        Self {
            domain: String::new(),
            generation: 0,
            read_at: None,
            values: None,
        }
    }
    fn fresh(&self, domain: &str) -> bool {
        self.domain == domain
            && self
                .read_at
                .is_some_and(|at| at.elapsed() < SETTINGS_CACHE_AGE)
    }
}
fn block_policy_cache() -> &'static Mutex<BlockPolicyCache> {
    BLOCK_POLICY.get_or_init(|| Mutex::new(BlockPolicyCache::empty()))
}
static POLICY_OPERATOR_PUBLISH: Mutex<()> = Mutex::new(());
pub(super) fn publish_interface_policy() -> Result<(), EngineError> {
    let _publish = POLICY_OPERATOR_PUBLISH
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let domain = settings_domain();
    {
        let mut cache = block_policy_cache()
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        cache.generation = cache.generation.wrapping_add(1);
        cache.values = None;
        cache.read_at = None;
        cache.domain = domain.clone();
    }
    let loaded = read_block_policy(&domain);
    let mut cache = block_policy_cache()
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    cache.generation = cache.generation.wrapping_add(1);
    cache.domain = domain;
    cache.read_at = Some(Instant::now());
    cache.values = loaded
        .as_ref()
        .ok()
        .map(|value| std::sync::Arc::new(value.clone()));
    loaded.map(|_| ())
}
fn refresh_policy_snapshot() {
    let domain = settings_domain();
    let generation = {
        let cache = block_policy_cache()
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        cache.generation
    };
    let loaded = read_block_policy(&domain);
    let mut cache = block_policy_cache()
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    if cache.generation != generation {
        return;
    }
    cache.domain = domain;
    cache.read_at = Some(Instant::now());
    if cache.values.as_deref() != loaded.as_ref().ok() {
        cache.values = loaded.ok().map(std::sync::Arc::new);
    }
}
