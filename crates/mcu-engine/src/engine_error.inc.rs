#[derive(Debug, Error)]
pub enum EngineError {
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
    #[error("app_unresponsive: the app timed out on {0} Accessibility reads and returned no usable elements; nothing was sent; wait and observe again")]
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
    #[error("replace_unsupported: the focused text cannot be read and selected safely; nothing was sent")]
    ReplaceUnsupported,
    #[error("text_route_unavailable: the requested text route cannot edit this focused element; nothing was sent")]
    TextRouteUnavailable,
    #[error("text_keys_require_foreground: detected Chromium cannot apply background key text; nothing was sent; retry with foreground lease or auto/value")]
    TextKeysRequireForeground,
    #[error("unsupported_text_character: text contains a control character this route cannot insert; nothing was sent")]
    UnsupportedTextCharacter,
    #[error("invalid_text_range: the focused selection is outside the text or splits a UTF-16 scalar; nothing was sent")]
    InvalidTextRange,
    #[error("text_not_found: the exact text and supplied context were not found; nothing was sent")]
    TextNotFound,
    #[error(
        "ambiguous_text: the exact text and supplied context matched more than once; nothing was sent"
    )]
    AmbiguousText,
    #[error("no_focused_element: the observation contains no focused content element; nothing was sent")]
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
    #[error("pointer_frame_unavailable: the observed element has no finite non-empty frame; nothing was sent")]
    PointerFrameUnavailable,
    #[error("pointer_window_unavailable: the observed element has no current app window; nothing was sent")]
    PointerWindowUnavailable,
    #[error("outside_app_window: the observed element center is outside its current app window; nothing was sent")]
    PointerOutsideWindow,
    #[error("pointer_requires_foreground: this app does not honor a background drag without real hardware cursor/button state; nothing was sent; retry with foreground lease if policy allows")]
    PointerRequiresForeground,
    #[error("window_routing_unavailable: CGEventSetWindowLocation is unavailable; nothing was sent")]
    WindowRoutingUnavailable,
    #[error("skylight_unavailable: SLEventPostToPid is unavailable; nothing was sent; use pointer_route pid")]
    SkyLightUnavailable,
    #[error("pointer_position_unavailable: the hardware cursor position could not be read; nothing was sent")]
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
    #[error("substitution_guard_failed: the independent substitution owner failed before typing; nothing was sent")]
    SubstitutionGuardFailed,
    #[error("substitution_guard_timeout: the independent substitution owner did not become ready; nothing was sent")]
    SubstitutionGuardTimeout,
    #[error("substitution_journal_failed: app-domain preferences could not be journaled or recovered; nothing was sent")]
    SubstitutionJournalFailed,
    #[error("substitution_restore_unconfirmed: app-domain preference restoration was not confirmed; observe before deciding what happened and do not replay")]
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
    #[error("engine_transport_failed: {0}")]
    Transport(String),
    #[error("cancelled: the engine request was cancelled before dispatch; nothing was sent")]
    CancelledBeforeDispatch,
    #[error("request_timeout: the engine request deadline expired before dispatch; nothing was sent")]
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

impl EngineError {
    pub fn code(&self) -> &str {
        match self {
            Self::UnsupportedPlatform => "unsupported_platform",
            Self::ApplicationDiscovery(_) => "application_discovery_failed",
            Self::ApplicationNotFound => "application_not_found",
            Self::ApplicationAmbiguous(_) => "application_ambiguous",
            Self::ProtectedTarget(_) => "security_dialog_protected",
            Self::WorkerTarget => "worker_ui_protected",
            Self::UserBlocked => "consent_denied",
            Self::AccessibilityNotAllowed => "accessibility_not_allowed",
            Self::AccessibilityRead(_) => "accessibility_read_failed",
            Self::ScreenRecordingNotAllowed => "screen_recording_not_allowed",
            Self::WindowNotFound => "window_not_found",
            Self::Capture(_) => "capture_failed",
            Self::StaleObservation => "stale_observation",
            Self::ElementNotObserved => "element_not_observed",
            Self::ElementChanged => "element_changed",
            Self::ElementIdentityUnavailable => "element_identity_unavailable",
            Self::ElementDisabled => "element_disabled",
            Self::ActionUnsupported(_) => "unsupported_action",
            Self::ActionPreparation(_) => "action_preparation_failed",
            Self::InvalidInput(_) => "invalid_input",
            Self::AppUnresponsive(_) => "app_unresponsive",
            Self::InvalidDragPath(_) => "invalid_drag_path",
            Self::SecureField => "secure_field",
            Self::ValueTargetUnsupported => "unsupported_value_target",
            Self::WouldReplaceContent => "would_replace_content",
            Self::ReplaceUnsupported => "replace_unsupported",
            Self::TextRouteUnavailable => "text_route_unavailable",
            Self::TextKeysRequireForeground => "text_keys_require_foreground",
            Self::UnsupportedTextCharacter => "unsupported_text_character",
            Self::InvalidTextRange => "invalid_text_range",
            Self::TextNotFound => "text_not_found",
            Self::AmbiguousText => "ambiguous_text",
            Self::NoFocusedElement => "no_focused_element",
            Self::UnsupportedKey(_) => "unsupported_key",
            Self::MenuBarUnavailable => "menu_bar_unavailable",
            Self::MenuShortcutNotFound(_) => "menu_shortcut_not_found",
            Self::MenuItemDisabled(_) => "menu_item_disabled",
            Self::MenuSearchIncomplete => "menu_search_incomplete",
            Self::MenuChanged => "menu_changed",
            Self::PointerFrameUnavailable => "pointer_frame_unavailable",
            Self::PointerWindowUnavailable => "pointer_window_unavailable",
            Self::PointerOutsideWindow => "outside_app_window",
            Self::PointerRequiresForeground => "pointer_requires_foreground",
            Self::WindowRoutingUnavailable => "window_routing_unavailable",
            Self::SkyLightUnavailable => "skylight_unavailable",
            Self::PointerPositionUnavailable => "pointer_position_unavailable",
            Self::PointerWarpFailed(_) => "pointer_warp_failed",
            Self::ForegroundPointerPreparation(_) => "foreground_pointer_preparation_failed",
            Self::EventCreation => "event_creation_failed",
            Self::InputInterrupted => "user_interaction_active",
            Self::AppTerminatedDuringInput => "app_terminated",
            Self::PhysicalInputInterrupted(_) => "physical_input_interrupted",
            Self::AccessibilityActionOutcomeUnknown(_) => "accessibility_action_outcome_unknown",
            Self::TypeTextOutcomeUnknown => "type_text_outcome_unknown",
            Self::SubstitutionGuardFailed => "substitution_guard_failed",
            Self::SubstitutionGuardTimeout => "substitution_guard_timeout",
            Self::SubstitutionJournalFailed => "substitution_journal_failed",
            Self::SubstitutionRestoreUnconfirmed => "substitution_restore_unconfirmed",
            Self::SuccessorInterrupted(_) => "successor_interrupted",
            Self::InterventionMonitorUnavailable => "intervention_monitor_unavailable",
            Self::UserInteractionActive(_) => "user_interaction_active",
            Self::UserInterventionRequiresObservation => {
                "user_intervention_requires_observation"
            }
            Self::Remote { code, .. } => code,
            Self::Transport(_) => "engine_transport_failed",
            Self::CancelledBeforeDispatch => "cancelled",
            Self::TimeoutBeforeDispatch => "request_timeout",
            Self::CancelledAfterDispatch => "cancelled_after_dispatch",
            Self::TimeoutAfterDispatch => "request_timeout",
            Self::OperatorPaused => "operator_paused",
            Self::AppStoppedByUser => "app_stopped_by_user",
            Self::ForegroundBlocked(_) => "foreground_blocked_by_policy",
            Self::ForegroundActivationFailed => "foreground_activation_failed",
            Self::ForegroundChanged => "foreground_changed",
            Self::ForegroundLeaseInterrupted(_) => "foreground_lease_interrupted",
        }
    }

    pub fn outcome(&self) -> Outcome {
        match self {
            Self::ProtectedTarget(_)
            | Self::WorkerTarget
            | Self::UserBlocked
            | Self::StaleObservation
            | Self::ElementNotObserved
            | Self::ElementChanged
            | Self::ElementIdentityUnavailable
            | Self::ElementDisabled
            | Self::ActionUnsupported(_)
            | Self::ActionPreparation(_)
            | Self::InvalidInput(_)
            | Self::AppUnresponsive(_)
            | Self::InvalidDragPath(_)
            | Self::SecureField
            | Self::ValueTargetUnsupported
            | Self::WouldReplaceContent
            | Self::ReplaceUnsupported
            | Self::TextRouteUnavailable
            | Self::TextKeysRequireForeground
            | Self::UnsupportedTextCharacter
            | Self::InvalidTextRange
            | Self::TextNotFound
            | Self::AmbiguousText
            | Self::NoFocusedElement
            | Self::UnsupportedKey(_)
            | Self::MenuBarUnavailable
            | Self::MenuShortcutNotFound(_)
            | Self::MenuItemDisabled(_)
            | Self::MenuSearchIncomplete
            | Self::MenuChanged
            | Self::PointerFrameUnavailable
            | Self::PointerWindowUnavailable
            | Self::PointerOutsideWindow
            | Self::PointerRequiresForeground
            | Self::WindowRoutingUnavailable
            | Self::SkyLightUnavailable
            | Self::PointerPositionUnavailable
            | Self::InterventionMonitorUnavailable
            | Self::SubstitutionGuardFailed
            | Self::SubstitutionGuardTimeout
            | Self::SubstitutionJournalFailed
            | Self::UserInteractionActive(_)
            | Self::UserInterventionRequiresObservation => Outcome::Refused,
            Self::OperatorPaused | Self::AppStoppedByUser => Outcome::Refused,
            Self::ForegroundBlocked(_) => Outcome::Refused,
            Self::ForegroundActivationFailed => Outcome::Refused,
            Self::ForegroundChanged => Outcome::Unknown,
            Self::ForegroundLeaseInterrupted(_) => Outcome::Unknown,
            Self::AccessibilityActionOutcomeUnknown(_)
            | Self::TypeTextOutcomeUnknown
            | Self::SubstitutionRestoreUnconfirmed
            | Self::SuccessorInterrupted(_)
            | Self::InputInterrupted
            | Self::AppTerminatedDuringInput
            | Self::PhysicalInputInterrupted(_)
            | Self::PointerWarpFailed(_) => Outcome::Unknown,
            Self::ForegroundPointerPreparation(_) => Outcome::Unknown,
            Self::Remote { outcome, .. } => *outcome,
            Self::CancelledBeforeDispatch => Outcome::Cancelled,
            Self::TimeoutBeforeDispatch => Outcome::Timeout,
            Self::CancelledAfterDispatch | Self::TimeoutAfterDispatch => Outcome::Unknown,
            _ => Outcome::Error,
        }
    }
}
