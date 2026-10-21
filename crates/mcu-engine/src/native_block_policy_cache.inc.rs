struct BlockPolicyCache {
    domain: String,
    read_at: Instant,
    blocked_apps: HashSet<String>,
    block_password_managers: bool,
    block_finance: bool,
    block_developer_tools: bool,
}

impl BlockPolicyCache {
    fn empty() -> Self {
        Self {
            domain: String::new(),
            read_at: Instant::now()
                .checked_sub(SETTINGS_CACHE_AGE)
                .unwrap_or_else(Instant::now),
            blocked_apps: HashSet::new(),
            block_password_managers: false,
            block_finance: false,
            block_developer_tools: false,
        }
    }

    fn refresh(&mut self) {
        let domain = settings_domain();
        if self.domain != domain || self.read_at.elapsed() >= SETTINGS_CACHE_AGE {
            let values = read_block_policy(&domain);
            self.blocked_apps = values.blocked_apps;
            self.block_password_managers = values.block_password_managers;
            self.block_finance = values.block_finance;
            self.block_developer_tools = values.block_developer_tools;
            self.domain = domain;
            self.read_at = Instant::now();
        }
    }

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

    fn blocks(&mut self, app: &RunningApplication) -> bool {
        self.refresh();
        self.blocks_known(app)
            || (app.bundle_id.is_some()
                && self.blocks_category(application_category(app).as_deref()))
    }

    fn blocks_retained(&mut self, app: &RunningApplication, native: &NSRunningApplication) -> bool {
        self.refresh();
        if self.blocks_known(app) {
            return true;
        }
        if !self.block_finance && !self.block_developer_tools {
            return false;
        }
        match retained_application_category(native) {
            Ok(category) => self.blocks_category(category.as_deref()),
            Err(()) => true, // An enabled category rule cannot be evaluated: refuse.
        }
    }
}
