    use std::collections::{HashMap, HashSet};
    use std::ffi::c_void;
    use std::path::Path;
    use std::sync::{Mutex, OnceLock};
    use std::time::{Duration, Instant};

    use accessibility::{AXAttribute, AXUIElement, AXUIElementAttributes};
    use accessibility_sys::{
        kAXErrorAttributeUnsupported, kAXErrorCannotComplete, kAXErrorNoValue,
        AXIsProcessTrusted, AXUIElementCopyElementAtPosition,
        AXUIElementRef, AXValueCreate, AXValueGetType, AXValueGetValue, AXValueRef,
        kAXMenuBarAttribute, kAXMenuBarItemRole, kAXMenuItemCmdCharAttribute,
        kAXMenuItemCmdModifiersAttribute, kAXMenuItemCmdVirtualKeyAttribute, kAXMenuItemRole,
        kAXHorizontalScrollBarAttribute, kAXMaxValueAttribute, kAXMenuRole, kAXMinValueAttribute,
        kAXOrientationAttribute, kAXPositionAttribute, kAXScrollAreaRole, kAXSecureTextFieldSubrole,
        kAXFocusedUIElementAttribute, kAXSelectedTextAttribute,
        kAXSelectedTextRangeAttribute, kAXSizeAttribute,
        kAXValueTypeCFRange, kAXValueTypeCGPoint, kAXValueTypeCGSize, kAXVerticalOrientationValue,
        kAXVerticalScrollBarAttribute,
    };
    use core_foundation::{
        array::CFArray,
        base::{CFEqual, CFHash, CFHashCode, CFRetain, CFRange, CFType, TCFType},
        boolean::CFBoolean,
        dictionary::CFDictionary,
        number::CFNumber,
        string::CFString,
        url::CFURL,
    };
    use core_foundation_sys::bundle::CFBundleCopyInfoDictionaryForURL;
    use core_foundation_sys::preferences::{
        CFPreferencesCopyAppValue, CFPreferencesGetAppBooleanValue,
        kCFPreferencesAnyApplication,
    };
    use core_graphics::access::ScreenCaptureAccess;
    use core_graphics::{
        display::CGDisplay,
        event::{
            CGEvent, CGEventFlags, CGEventTapLocation, CGEventType, CGMouseButton, EventField,
            ScrollEventUnit,
        },
        event_source::{CGEventSource, CGEventSourceStateID},
        geometry::{CGPoint, CGRect, CGSize},
        window::{
            CGWindowID, copy_window_info, create_description_from_array,
            create_window_list,
            kCGNullWindowID, kCGWindowAlpha, kCGWindowBounds,
            kCGWindowLayer, kCGWindowListExcludeDesktopElements,
            kCGWindowIsOnscreen,
            kCGWindowListOptionOnScreenOnly, kCGWindowName, kCGWindowNumber, kCGWindowOwnerPID,
        },
    };
    use foreign_types::ForeignType;
    use objc2_app_kit::{
        NSApplicationActivationOptions, NSApplicationActivationPolicy, NSEvent,
        NSEventModifierFlags, NSEventType, NSRunningApplication, NSWorkspace,
    };
    use objc2_foundation::{NSPoint, NSProcessInfo, NSString};

    use super::{
        AX_READ_TIMEOUT, ActionResult, ActivationPolicy, AppTarget, AppUnresponsiveStatus,
        ApplicationSnapshot, Blocker, BlockerScanStatus, BlockerSnapshot,
        CaptureConsentOutcome, CaptureConsentStatus, CapturePromptState,
        CaptureOptions, ClickOptions, Distraction, DragDeliveryRoute, DragOptions, DragResult,
        ElementFrame, EngineError, EngineSnapshot, InsertTextOptions,
        InterventionStatus, KeyDelivery, KeyRoute, KeyRouteResult, MovePointerOptions,
        OBSERVATION_BUDGET, Observation, ObserveOptions, ObservedAction, ObservedElement,
        ObservedWindow,
        Permissions, PlatformCapabilities, PointerAppKind, PointerButton, PointerPoint,
        PointerRoute, PointerRouteRequest, PointerRouteResult, RequestControl, RunningApplication,
        ScreenCapture, ScrollAxisResult, ScrollDeliveryRoute, ScrollDirection,
        ScrollEffectDirection, ScrollFallbackReason, ScrollOptions, ScrollResult,
        SelectTextOptions, StoredObservation, TextDeliveryRoute, TextRange, TextRoute,
        TextSelection, TypeTextMode, TypeTextOptions, TypingResult,
        TypingVerification, ReplacedTextResult, VALIDATION_BUDGET,
        WebAccessibilityStatus, WheelInversionResult, WheelInversionSource, WindowBounds,
    };

    const PROTECTED_BUNDLES: &[(&str, &str)] = &[
        ("com.apple.SecurityAgent", "system_security"),
        ("com.apple.LocalAuthentication.UIAgent", "system_security"),
        (
            "com.apple.LocalAuthenticationRemoteService",
            "system_security",
        ),
        (
            "com.apple.security.Keychain-Circle-Notification",
            "system_security",
        ),
        ("com.apple.EscrowSecurityAlert", "system_security"),
        ("com.apple.NetAuthAgent", "system_security"),
        (
            "com.apple.accessibility.universalAccessAuthWarn",
            "system_permission",
        ),
        (
            "com.apple.tcc.AuthorizationPromptService",
            "system_permission",
        ),
        ("com.apple.CoreLocationAgent", "system_permission"),
        ("com.apple.screencaptureui", "system_permission"),
        ("com.apple.UserNotificationCenter", "system_alert"),
        ("com.apple.coreservices.uiagent", "system_gatekeeper"),
        ("com.apple.XProtectFramework.XProtect", "system_gatekeeper"),
    ];

    const PROTECTED_EXECUTABLES: &[(&str, &str)] = &[
        ("SecurityAgent", "com.apple.SecurityAgent"),
        ("coreautha", "com.apple.LocalAuthentication.UIAgent"),
        (
            "LocalAuthenticationRemoteService",
            "com.apple.LocalAuthenticationRemoteService",
        ),
        (
            "universalAccessAuthWarn",
            "com.apple.accessibility.universalAccessAuthWarn",
        ),
        (
            "AuthorizationPromptService",
            "com.apple.tcc.AuthorizationPromptService",
        ),
        ("UserNotificationCenter", "com.apple.UserNotificationCenter"),
        ("CoreServicesUIAgent", "com.apple.coreservices.uiagent"),
        ("XProtect", "com.apple.XProtectFramework.XProtect"),
        ("screencaptureui", "com.apple.screencaptureui"),
        ("CoreLocationAgent", "com.apple.CoreLocationAgent"),
        ("EscrowSecurityAlert", "com.apple.EscrowSecurityAlert"),
        ("NetAuthAgent", "com.apple.NetAuthAgent"),
    ];

    const DEFAULT_SETTINGS_DOMAIN: &str = "dev.novnski.macos-computer-use.worker";
    const SETTINGS_CACHE_AGE: Duration = Duration::from_secs(1);
    const PASSWORD_MANAGERS: &[&str] = &[
        "com.1password.1password",
        "com.agilebits.onepassword7",
        "com.agilebits.onepassword-osx",
        "com.agilebits.onepassword4",
        "com.bitwarden.desktop",
        "com.lastpass.LastPass",
        "com.dashlane.Dashlane",
        "com.dashlane.dashlanephonefinal",
        "org.keepassxc.keepassxc",
        "com.keepassium.mac",
        "in.sinew.Enpass-Desktop",
        "com.callpod.keepermac.lite",
        "com.keepersecurity.keeper",
        "com.nordpass.macos.NordPass",
        "me.proton.pass.electron",
        "com.apple.Passwords",
        "com.markmcguill.strongbox.mac",
        "com.siber.roboform",
        "com.roboform.desktop",
        "com.agilebits.onepassword",
        "com.apple.keychainaccess",
    ];
    const FINANCE_APPS: &[&str] = &[
        "com.coinbase.Coinbase",
        "com.coinbase.wallet",
        "com.ledger.live",
        "io.trezor.TrezorSuite",
        "com.electron.exodus",
        "org.electrum.electrum",
        "com.binance.BinanceDesktop",
        "com.kraken.desktop",
        "com.tradingview.tradingviewapp.desktop",
        "com.interactivebrokers.tws",
        "com.interactivebrokers.ibkr",
        "com.webull.desktop.v1",
        "com.webull.trade",
        "com.robinhood.desktop",
        "com.tdameritrade.thinkorswim",
        "com.schwab.thinkorswim",
        "net.metaquotes.MetaTrader5",
        "com.etoro.desktop",
        "com.revolut.desktop",
        "com.wise.desktop",
        "com.paypal.desktop",
    ];
    const DEVELOPER_APPS: &[&str] = &[
        "com.apple.Terminal",
        "com.googlecode.iterm2",
        "dev.warp.Warp-Stable",
        "dev.warp.Warp",
        "dev.warp.Warp-Preview",
        "com.mitchellh.ghostty",
        "net.kovidgoyal.kitty",
        "org.alacritty",
        "io.alacritty",
        "com.github.wez.wezterm",
        "co.zeit.hyper",
        "org.tabby",
        "com.raphaelamorim.rio",
        "com.termius-dmg.mac",
        "com.panic.Prompt3",
        "com.apple.dt.Xcode",
        "com.microsoft.VSCode",
        "com.microsoft.VSCodeInsiders",
        "com.visualstudio.code.oss",
        "com.vscodium",
        "com.todesktop.230313mzl4w4u92",
        "com.exafunction.windsurf",
        "dev.zed.Zed",
        "dev.zed.Zed-Preview",
        "com.sublimetext.4",
        "com.sublimetext.3",
        "com.panic.Nova",
        "com.google.android.studio",
        "org.vim.MacVim",
        "org.gnu.Emacs",
        "com.barebones.bbedit",
    ];
    static BLOCK_POLICY: OnceLock<Mutex<BlockPolicyCache>> = OnceLock::new();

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

        fn blocks(&mut self, app: &RunningApplication) -> bool {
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
            if target_key(app).is_some_and(|key| self.blocked_apps.contains(&key)) {
                return true;
            }
            let Some(bundle) = app.bundle_id.as_deref() else {
                return false;
            };
            if (self.block_password_managers && PASSWORD_MANAGERS.contains(&bundle))
                || (self.block_finance && FINANCE_APPS.contains(&bundle))
                || (self.block_developer_tools
                    && (DEVELOPER_APPS.contains(&bundle) || bundle.starts_with("com.jetbrains.")))
            {
                return true;
            }
            match application_category(app).as_deref() {
                Some("public.app-category.finance") => self.block_finance,
                Some("public.app-category.developer-tools") => self.block_developer_tools,
                _ => false,
            }
        }
    }

    #[derive(Default)]
    struct BlockPolicyValues {
        blocked_apps: HashSet<String>,
        block_password_managers: bool,
        block_finance: bool,
        block_developer_tools: bool,
    }

    pub fn snapshot() -> Result<EngineSnapshot, EngineError> {
        Ok(EngineSnapshot {
            runtime: "rust".to_string(),
            phase: "native_read_path".to_string(),
            platform: platform(),
            permissions: permissions(),
            applications: applications()?,
        })
    }

    pub fn platform() -> PlatformCapabilities {
        let version = NSProcessInfo::processInfo()
            .operatingSystemVersionString()
            .to_string();
        let architecture = match std::env::consts::ARCH {
            "aarch64" => "arm64",
            value => value,
        };
        PlatformCapabilities {
            os: "macos".to_string(),
            architecture: architecture.to_string(),
            os_version: format!("macOS {version}"),
            accessibility_api: true,
            screen_capture_api: true,
            gpui_shell: true,
        }
    }

    pub fn permissions() -> Permissions {
        // SAFETY: AXIsProcessTrusted is a parameterless, read-only system permission query.
        let accessibility = unsafe { AXIsProcessTrusted() };
        Permissions {
            accessibility,
            screen_recording: ScreenCaptureAccess.preflight(),
            passive: true,
            screen_capture: capture_consent_snapshot(),
        }
    }

    pub fn permissions_with_confirmation() -> Permissions {
        let mut current = permissions();
        current.screen_capture = capture_consent_status(current.accessibility);
        current
    }

    pub fn applications() -> Result<ApplicationSnapshot, EngineError> {
        let workspace = NSWorkspace::sharedWorkspace();
        let frontmost = workspace
            .frontmostApplication()
            .as_deref()
            .and_then(application)
            .filter(|app| protected_kind(app).is_none() && !is_worker(app));
        let mut running = workspace
            .runningApplications()
            .iter()
            .filter_map(|app| application(&app))
            .filter(|app| protected_kind(app).is_none() && !is_worker(app))
            .collect::<Vec<_>>();
        running.sort_by(|left, right| {
            left.name
                .to_ascii_lowercase()
                .cmp(&right.name.to_ascii_lowercase())
                .then_with(|| left.pid.cmp(&right.pid))
        });
        Ok(ApplicationSnapshot { frontmost, running })
    }

    pub fn observe(
        options: &ObserveOptions,
        observation_id: String,
        ttl: Duration,
        control: Option<&RequestControl>,
    ) -> Result<Observation, EngineError> {
        observe_with_deadline(options, observation_id, ttl, control, None, None)
            .map(|(observation, _)| observation)
    }

    pub fn observe_successor(
        options: &ObserveOptions,
        observation_id: String,
        ttl: Duration,
        control: Option<&RequestControl>,
        deadline: Instant,
        prior_elements: &[ObservedElement],
    ) -> Result<(Observation, bool), EngineError> {
        observe_with_deadline(
            options,
            observation_id,
            ttl,
            control,
            Some(deadline),
            Some(prior_elements),
        )
    }

    fn observe_with_deadline(
        options: &ObserveOptions,
        observation_id: String,
        ttl: Duration,
        control: Option<&RequestControl>,
        successor_deadline: Option<Instant>,
        prior_elements: Option<&[ObservedElement]>,
    ) -> Result<(Observation, bool), EngineError> {
        if !permissions().accessibility {
            return Err(EngineError::AccessibilityNotAllowed);
        }
        let started = Instant::now();
        let app = resolve_target(&options.target)?;
        let root = AXUIElement::application(app.pid);
        let mut elements = Vec::with_capacity(options.limit.min(256));
        let mut truncated = false;
        let mut selected = None;
        let mut cancelled = None;
        let deadline = successor_deadline.unwrap_or_else(|| Instant::now() + OBSERVATION_BUDGET);
        let mut budget = if successor_deadline.is_some() {
            NativeAxReadBudget::successor(deadline)
        } else {
            NativeAxReadBudget::new(deadline)
        };
        let web_accessibility = options
            .request_web_accessibility
            .then(|| enable_chromium_accessibility(&app, &root, &mut budget))
            .flatten();
        let roots = observation_roots_budgeted(&root, &mut budget);
        let mut seen = HashSet::new();
        let prior_child_counts = prior_elements.map(|elements| {
            elements
                .iter()
                .map(|element| (element.id.clone(), element.child_count))
                .collect::<HashMap<_, _>>()
        });
        {
            let mut traversal = Traversal {
                pid: app.pid,
                budget: &mut budget,
                options,
                rows: &mut elements,
                truncated: &mut truncated,
                wanted: None,
                selected: &mut selected,
                deadline,
                seen: &mut seen,
                prior_child_counts: prior_child_counts.as_ref(),
                control,
                cancelled: &mut cancelled,
            };
            for entry in roots {
                visit(&entry, 0, None, &mut traversal);
                if traversal.rows.len() >= options.limit {
                    *traversal.truncated = true;
                    break;
                }
            }
        }
        if let Some(error) = cancelled {
            return Err(error);
        }
        let timed_out_reads = budget.timed_out();
        let stopped = budget.stopped();
        let truncated_by_time = Instant::now() >= deadline;
        let structurally_complete = budget.structurally_complete();
        if elements.is_empty() && timed_out_reads > 0 {
            return Err(EngineError::AppUnresponsive(timed_out_reads));
        }
        let windows = observed_windows(app.pid, &elements);
        let (native_blockers, blocker_scan) = if options.include_blockers {
            external_blockers(Some(&app))
        } else {
            (Vec::new(), None)
        };
        let observation = Observation {
            observation_id,
            observed_at: chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
            expires_in_ms: u64::try_from(ttl.as_millis()).unwrap_or(u64::MAX),
            app,
            intervention: InterventionStatus::unavailable(0),
            windows,
            native_blockers,
            blocker_scan,
            distractions: Vec::new(),
            elements,
            truncated: truncated || !structurally_complete,
            elapsed_ms: started.elapsed().as_secs_f64() * 1_000.0,
            content_policy: "scalar_values_secure_redacted".to_string(),
            app_unresponsive: (timed_out_reads > 0).then_some(AppUnresponsiveStatus {
                timed_out_reads,
                stopped,
            }),
            truncated_by_time,
            web_accessibility,
        };
        Ok((observation, structurally_complete))
    }

    fn observation_roots_budgeted(
        root: &AXUIElement,
        budget: &mut NativeAxReadBudget,
    ) -> Vec<AXUIElement> {
        let windows = budget
            .read_structural(root, true, || root.windows())
            .map(|windows| windows.iter().map(|window| window.clone()).collect::<Vec<_>>())
            .unwrap_or_default();
        if !windows.is_empty() {
            return windows;
        }
        if let Some(window) = budget.read_structural(root, true, || root.focused_window()) {
            return vec![window];
        }
        if let Some(window) = budget.read_structural(root, true, || root.main_window()) {
            return vec![window];
        }
        vec![root.clone()]
    }

    fn process_missing(pid: i32) -> bool {
        if pid <= 0 {
            return true;
        }
        // SAFETY: kill(pid, 0) sends no signal and only checks process existence.
        (unsafe { libc::kill(pid, 0) }) != 0
            && std::io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH)
    }

    pub(super) fn process_terminated(pid: i32) -> bool {
        process_missing(pid)
            || NSRunningApplication::runningApplicationWithProcessIdentifier(pid)
                .as_deref()
                // AppKit can temporarily miss a live PID during a long key sequence.
                // Only an explicit terminated entry or an OS-confirmed ESRCH is death.
                .is_some_and(NSRunningApplication::isTerminated)
    }
