    use std::collections::{HashMap, HashSet};
    use std::ffi::c_void;
    use std::path::Path;
    use std::sync::{Mutex, OnceLock};
    use std::time::{Duration, Instant};

    use accessibility::{AXAttribute, AXUIElement, AXUIElementAttributes};
    use accessibility_sys::{
        kAXErrorAttributeUnsupported, kAXErrorCannotComplete, kAXErrorFailure, kAXErrorNoValue,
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

    include!("native_block_policy_cache.inc.rs");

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

    fn accessibility_granted() -> bool {
        // SAFETY: AXIsProcessTrusted is a parameterless, read-only system permission query.
        !super::simulated_missing_grants() && unsafe { AXIsProcessTrusted() }
    }

    pub fn permissions() -> Permissions {
        let accessibility = accessibility_granted();
        Permissions {
            accessibility,
            screen_recording: !super::simulated_missing_grants() && ScreenCaptureAccess.preflight(),
            passive: true,
            screen_capture: capture_consent_snapshot(),
            automation_prompt: if structured_automation_prompt(){super::AutomationPromptDefault::Allow}else{super::AutomationPromptDefault::Never},
        }
    }

    pub fn permissions_with_confirmation() -> Permissions {
        let mut current = permissions();
        current.screen_capture = capture_consent_status(current.accessibility);
        current
    }

    fn foreground_application(pid: i32) -> Option<RunningApplication> {
        let mut front = system_native_application(pid).as_deref().and_then(application)?;
        if protected_kind(&front).is_some() || is_worker(&front) {
            return None;
        }
        front.active = true;
        Some(front)
    }

    pub fn applications() -> Result<ApplicationSnapshot, EngineError> {
        let (inventory, foreground) = super::exception_boundary::applications()?;
        // A headless engine does not pump the main run loop that refreshes Workspace's front app.
        let front_pid = super::app_activation::window_server_frontmost_pid()
            .or_else(|| foreground.as_deref().map(NSRunningApplication::processIdentifier));
        let visible = |app: &RunningApplication| protected_kind(app).is_none() && !is_worker(app);
        let mut running = inventory
            .iter()
            .filter_map(|app| application(&app))
            .filter(visible)
            .collect::<Vec<_>>();
        let frontmost = front_pid.and_then(|pid| {
            let front = foreground_application(pid)?;
            if !running.iter().any(|app| app.pid == pid) {
                running.push(front.clone());
            }
            Some(front)
        });
        for app in &mut running {
            app.active = Some(app.pid) == front_pid;
        }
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
        if !accessibility_granted() {
            return Err(EngineError::AccessibilityNotAllowed);
        }
        let started = Instant::now();
        let app = resolve_target(&options.target)?;
        if let Ok(identity)=input_policy_identity(&app){let _=request_input_policy(&identity);}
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
        let mut window_ids=HashMap::new();
        let (roots, sheet_window) = perception_observation_roots(&root,app.pid,options,&mut budget,control,&mut window_ids)?;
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
            for entry in &roots {
                visit(entry, 0, None, &mut traversal);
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
        let mut windows = observed_windows(app.pid, &elements,&window_ids);
        append_unreached_windows(app.pid, &mut windows, &window_ids);
        if let Some(sheet) = sheet_window
            && !windows.iter().any(|window| window.window_id == sheet.window_id)
        {
            windows.push(sheet);
        }
        let (native_blockers, blocker_scan) = if options.include_blockers {
            if truncated || !structurally_complete {
                add_blocker_buttons(app.pid, &mut elements);
            }
            name_remote_owners(&mut elements);
            external_blockers(Some(&app))
        } else {
            (Vec::new(), None)
        };
        let observation = Observation {
            authority_mode: super::ObservationAuthorityMode::Standard,
            focus_guard_events:Vec::new(),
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

    fn process_missing(pid: i32) -> bool {
        if pid <= 0 {
            return true;
        }
        // SAFETY: kill(pid, 0) sends no signal and only checks process existence.
        (unsafe { libc::kill(pid, 0) }) != 0
            && std::io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH)
    }

    // Once input has begun, intervention or target exit reports a potentially delivered action.
    fn dispatched_input_checkpoint(
        pid: i32,
        checkpoint: &mut impl FnMut() -> Result<(), EngineError>,
    ) -> Result<(), EngineError> {
        if process_terminated(pid) {
            return Err(EngineError::AppTerminatedDuringInput);
        }
        match checkpoint() {
            Ok(()) => Ok(()),
            Err(
                EngineError::InterventionMonitorUnavailable
                | EngineError::UserInteractionActive(_)
                | EngineError::UserInterventionRequiresObservation,
            ) => Err(EngineError::InputInterrupted),
            Err(EngineError::ForegroundChanged) if process_terminated(pid) => {
                Err(EngineError::AppTerminatedDuringInput)
            }
            Err(error) => Err(error),
        }
    }

    pub(super) fn process_terminated(pid: i32) -> bool {
        process_missing(pid)
            || NSRunningApplication::runningApplicationWithProcessIdentifier(pid)
                .as_deref()
                // AppKit can temporarily miss a live PID during a long key sequence.
                // Only an explicit terminated entry or an OS-confirmed ESRCH is death.
                .is_some_and(NSRunningApplication::isTerminated)
    }
