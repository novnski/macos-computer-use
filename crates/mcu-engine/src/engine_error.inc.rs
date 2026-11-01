#[derive(Debug, Error)]
pub enum EngineError {
    #[error("display_awake_not_allowed: the user has not allowed display sleep prevention in Activity settings")]
    DisplayAwakeNotAllowed,
    #[error("action_busy: another native action is running; nothing was sent")]
    ActionBusy,
    #[error("action_lock_unavailable: native action coordination failed ({0}); nothing was sent")]
    ActionLockUnavailable(String),
    #[error("invalid_step: {0}; nothing was sent")]
    InvalidStep(String),
    #[error(
        "system_action_outcome_unknown: dispatch authority was consumed ({0}); observe again before deciding what happened and do not replay"
    )]
    SystemOutcomeUnknown(String),
    #[error("native engine is available only on macOS")]
    UnsupportedPlatform,
    #[error("native application discovery failed: {0}")]
    ApplicationDiscovery(String),
    #[error("target application was not found")]
    ApplicationNotFound,
    #[error("target application is ambiguous ({0} matches)")]
    ApplicationAmbiguous(usize),
    #[error(
        "security_dialog_protected: target is protected system UI ({0}); nothing was read or sent"
    )]
    ProtectedTarget(String),
    #[error(
        "worker_ui_protected: the computer-use process cannot target itself; nothing was read or sent"
    )]
    WorkerTarget,
    #[error(
        "consent_denied: the target matches the user's Blocked Apps or blocked-category settings; nothing was read or sent"
    )]
    UserBlocked,
    #[error("Accessibility permission is not allowed; no prompt was shown")]
    AccessibilityNotAllowed,
    #[error("Accessibility read failed: {0}")]
    AccessibilityRead(String),
    #[error("Screen Recording permission is not allowed; no prompt was shown")]
    ScreenRecordingNotAllowed,
    #[error("no on-screen CoreGraphics window matched the target app")]
    WindowNotFound,
    #[error("window capture failed: {0}")]
    Capture(String),
    #[error("capture_excluded: this app is on the never-capture list ({0}); no image was returned")]
    CaptureExcluded(String),
    #[error(
        "screen_recording_consent_required: macOS Screen Recording confirmation is visible or unresolved, or ScreenCaptureKit declined capture; the user must answer/check the system prompt before a fresh capture; no image was returned"
    )]
    ScreenRecordingConsentRequired,
    #[error(
        "capture_privacy_incomplete: secure-field scan could not complete ({0}); no image was returned"
    )]
    CapturePrivacyIncomplete(String),
    #[error(
        "capture_timeout: ScreenCaptureKit did not finish before the capture deadline; no image was returned"
    )]
    CaptureTimeout,
    #[error("capture_cancelled: capture was cancelled; no image was returned")]
    CaptureCancelled,
    #[error(
        "stale_observation: the observation expired, was replaced, or was already used; nothing was sent"
    )]
    StaleObservation,
    #[error("element_not_observed: the element was not part of this observation; nothing was sent")]
    ElementNotObserved,
    #[error(
        "element_changed: the element's current role, identifier, title, or frame differs from the observation; nothing was sent"
    )]
    ElementChanged,
    #[error(
        "element_identity_unavailable: guarded actions require a frame and an identifier, title, or description; nothing was sent"
    )]
    ElementIdentityUnavailable,
    #[error("element_disabled: the observed element is currently disabled; nothing was sent")]
    ElementDisabled,
    #[error(
        "unsupported_action: the observed element does not currently expose {0}; nothing was sent"
    )]
    ActionUnsupported(String),
    #[error(
        "action_preparation_failed: native action timeout setup failed ({0}); nothing was sent"
    )]
    ActionPreparation(String),
    #[error("invalid_input: {0}; nothing was sent")]
    InvalidInput(String),
    #[error("invalid_expectation: {0}; nothing was sent")]
    InvalidExpectation(String),
    #[error(
        "app_unresponsive: the app timed out on {0} Accessibility reads and returned no usable elements; nothing was sent; wait and observe again"
    )]
    AppUnresponsive(u8),
    #[error("invalid_drag_path: {0}; nothing was sent")]
    InvalidDragPath(String),
    #[error("secure_field: secure text controls cannot be modified; nothing was sent")]
    SecureField,
    #[error(
        "unsupported_value_target: only settable text fields and text areas are supported; nothing was sent"
    )]
    ValueTargetUnsupported,
    #[error("would_replace_content: the focused text value is not empty; nothing was sent")]
    WouldReplaceContent,
    #[error(
        "replace_unsupported: the focused text cannot be read and selected safely; nothing was sent"
    )]
    ReplaceUnsupported,
    #[error(
        "text_route_unavailable: the requested text route cannot edit this focused element; nothing was sent"
    )]
    TextRouteUnavailable,
    #[error(
        "text_keys_require_foreground: detected Chromium cannot apply background key text; nothing was sent; retry with foreground lease or auto/value"
    )]
    TextKeysRequireForeground,
    #[error(
        "unsupported_text_character: text contains a control character this route cannot insert; nothing was sent"
    )]
    UnsupportedTextCharacter,
    #[error(
        "invalid_text_range: the focused selection is outside the text or splits a UTF-16 scalar; nothing was sent"
    )]
    InvalidTextRange,
    #[error("text_not_found: the exact text and supplied context were not found; nothing was sent")]
    TextNotFound,
    #[error(
        "ambiguous_text: the exact text and supplied context matched more than once; nothing was sent"
    )]
    AmbiguousText,
    #[error(
        "no_focused_element: the observation contains no focused content element; nothing was sent"
    )]
    NoFocusedElement,
    #[error("unsupported_key: {0}; nothing was sent")]
    UnsupportedKey(String),
    #[error(
        "menu_bar_unavailable: the app exposes no readable menu bar; nothing was sent; use observation_id for a focused key"
    )]
    MenuBarUnavailable,
    #[error(
        "menu_shortcut_not_found: no app menu command matches {0}; nothing was sent; observe the app and pass observation_id if this is a focused key"
    )]
    MenuShortcutNotFound(String),
    #[error("menu_item_disabled: {0} is disabled; nothing was sent")]
    MenuItemDisabled(String),
    #[error(
        "menu_search_incomplete: the bounded menu read ended before every command was checked; nothing was sent; retry or observe the app and pass observation_id"
    )]
    MenuSearchIncomplete,
    #[error(
        "menu_changed: the matched menu command changed before dispatch; nothing was sent; retry from fresh state"
    )]
    MenuChanged,
    #[error("menu_item_not_found: no menu item matches the exact path; nothing was sent")]
    MenuItemNotFound,
    #[error("ambiguous_menu_item: more than one sibling matches the path; nothing was sent")]
    AmbiguousMenuItem,
    #[error("menu_item_not_command: the path ends at a submenu; nothing was sent")]
    MenuItemNotCommand,
    #[error(
        "menu_item_protected: system UI, Apple menu and app-menu submenus are protected; nothing was sent"
    )]
    MenuItemProtected,
    #[error(
        "pointer_frame_unavailable: the observed element has no finite non-empty frame; nothing was sent"
    )]
    PointerFrameUnavailable,
    #[error(
        "pointer_window_unavailable: the observed element has no current app window; nothing was sent"
    )]
    PointerWindowUnavailable,
    #[error(
        "outside_app_window: the observed element center is outside its current app window; nothing was sent"
    )]
    PointerOutsideWindow,
    #[error(
        "pointer_requires_foreground: this app requires foreground pointer ownership for this event route; nothing was sent; use an observed Accessibility action or an authorized foreground lease"
    )]
    PointerRequiresForeground,
    #[error(
        "window_routing_unavailable: CGEventSetWindowLocation is unavailable; nothing was sent"
    )]
    WindowRoutingUnavailable,
    #[error(
        "skylight_unavailable: SLEventPostToPid is unavailable; nothing was sent; use pointer_route pid"
    )]
    SkyLightUnavailable,
    #[error(
        "pointer_position_unavailable: the hardware cursor position could not be read; nothing was sent"
    )]
    PointerPositionUnavailable,
    #[error(
        "pointer_warp_failed: foreground cursor movement or restoration failed (CoreGraphics error {0}); observe cursor and app state before deciding what happened and do not replay"
    )]
    PointerWarpFailed(i32),
    #[error(
        "foreground_pointer_preparation_failed: the target window or event changed after activation ({0}); cursor/app state was restored; observe before deciding what happened and do not replay"
    )]
    ForegroundPointerPreparation(String),
    #[error("event_creation_failed: could not construct the keyboard event; nothing was sent")]
    EventCreation,
    #[error(
        "user_interaction_active: external input interrupted a dispatched physical-input action; held input was released; observe again before deciding what to do and do not replay"
    )]
    InputInterrupted,
    #[error(
        "app_terminated: the target app quit during dispatched input; any held input was released where possible; observe a restarted app before deciding what to do and do not replay"
    )]
    AppTerminatedDuringInput,
    #[error(
        "physical_input_interrupted: dispatched physical input stopped ({0}); held input was released; observe again before deciding what to do and do not replay"
    )]
    PhysicalInputInterrupted(String),
    #[error(
        "accessibility_action_outcome_unknown: the observed action was dispatched but macOS returned {0}; do not replay it, observe again"
    )]
    AccessibilityActionOutcomeUnknown(String),
    #[error(
        "type_text_outcome_unknown: the focused text target changed or became unreadable after observation consumption; observe again before deciding what happened and do not replay"
    )]
    TypeTextOutcomeUnknown,
    #[error(
        "substitution_guard_failed: the independent substitution owner failed before typing; nothing was sent"
    )]
    SubstitutionGuardFailed,
    #[error(
        "substitution_guard_timeout: the independent substitution owner did not become ready; nothing was sent"
    )]
    SubstitutionGuardTimeout,
    #[error(
        "substitution_journal_failed: app-domain preferences could not be journaled or recovered; nothing was sent"
    )]
    SubstitutionJournalFailed,
    #[error(
        "substitution_restore_unconfirmed: app-domain preference restoration was not confirmed; observe before deciding what happened and do not replay"
    )]
    SubstitutionRestoreUnconfirmed,
    #[error(
        "successor_interrupted: follow-up observation after dispatch was interrupted ({0}); observe again before deciding what to do and do not replay"
    )]
    SuccessorInterrupted(String),
    #[error(
        "intervention_monitor_unavailable: the app input monitor is unavailable; nothing was sent; restore Accessibility access and observe again"
    )]
    InterventionMonitorUnavailable,
    #[error(
        "user_interaction_active: external input interrupted this app; wait at least {0} ms, then explicitly observe again; nothing was sent"
    )]
    UserInteractionActive(u64),
    #[error(
        "user_intervention_requires_observation: external input invalidated this observation; observe again before acting; nothing was sent"
    )]
    UserInterventionRequiresObservation,
    #[error("{code}: {message}")]
    Remote {
        code: String,
        message: String,
        outcome: Outcome,
    },
    #[error("{code}: {message}")]
    Structured {
        code: String,
        message: String,
        details: serde_json::Value,
    },
    #[error("engine_transport_failed: {0}")]
    Transport(String),
    #[error("cancelled: the engine request was cancelled before dispatch; nothing was sent")]
    CancelledBeforeDispatch,
    #[error(
        "request_timeout: the engine request deadline expired before dispatch; nothing was sent"
    )]
    TimeoutBeforeDispatch,
    #[error(
        "cancelled_after_dispatch: the engine request was cancelled after input dispatch; held input was released; observe before deciding what to do and do not replay"
    )]
    CancelledAfterDispatch,
    #[error(
        "request_timeout: the engine request deadline expired after input dispatch; held input was released; observe before deciding what to do and do not replay"
    )]
    TimeoutAfterDispatch,
    #[error("operator_paused: computer use is paused by the user; nothing was read or sent")]
    OperatorPaused,
    #[error(
        "app_stopped_by_user: the user stopped this app for the current session; nothing was read or sent"
    )]
    AppStoppedByUser,
    #[error("foreground_blocked_by_policy: {0}; nothing was activated or sent")]
    ForegroundBlocked(String),
    #[error("foreground_activation_failed: the target did not become frontmost; nothing was sent")]
    ForegroundActivationFailed,
    #[error(
        "foreground_changed: the target left the foreground during input; held input was released and the previous app was restored; observe before deciding what to do and do not replay"
    )]
    ForegroundChanged,
    #[error(
        "foreground_lease_interrupted: foreground lease stopped after dispatch ({0}); held input was released and the previous app was restored; observe before deciding what to do and do not replay"
    )]
    ForegroundLeaseInterrupted(String),
}

include!("engine_error_impl.inc.rs");
