pub(crate) fn refused(code: &str, message: &str) -> EngineError {
    EngineError::Remote { code: code.into(), message: message.into(), outcome: Outcome::Refused }
}

impl EngineError {
    pub fn code(&self) -> &str {
        match self {
            Self::DisplayAwakeNotAllowed=>"display_awake_not_allowed",
            Self::ActionBusy => "action_busy",
            Self::ActionLockUnavailable(_) => "action_lock_unavailable",
            Self::InvalidStep(_) => "invalid_step",
            Self::SystemOutcomeUnknown(_) => "system_action_outcome_unknown",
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
            Self::CaptureExcluded(_) => "capture_excluded",
            Self::ScreenRecordingConsentRequired => "screen_recording_consent_required",
            Self::CapturePrivacyIncomplete(_) => "capture_privacy_incomplete",
            Self::CaptureTimeout => "capture_timeout",
            Self::CaptureCancelled => "capture_cancelled",
            Self::StaleObservation => "stale_observation",
            Self::ElementNotObserved => "element_not_observed",
            Self::ElementChanged => "element_changed",
            Self::ElementIdentityUnavailable => "element_identity_unavailable",
            Self::ElementDisabled => "element_disabled",
            Self::ActionUnsupported(_) => "unsupported_action",
            Self::ActionPreparation(_) => "action_preparation_failed",
            Self::InvalidInput(_) => "invalid_input",
            Self::InvalidExpectation(_) => "invalid_expectation",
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
            Self::MenuItemNotFound => "menu_item_not_found",
            Self::AmbiguousMenuItem => "ambiguous_menu_item",
            Self::MenuItemNotCommand => "menu_item_not_command",
            Self::MenuItemProtected => "menu_item_protected",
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
            Self::UserInterventionRequiresObservation => "user_intervention_requires_observation",
            Self::Remote { code, .. } => code,
            Self::Structured { code, .. } => code,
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
            Self::DisplayAwakeNotAllowed | Self::ActionBusy | Self::ActionLockUnavailable(_) | Self::InvalidStep(_) => Outcome::Refused,
            Self::ProtectedTarget(_)
            | Self::CaptureExcluded(_)
            | Self::ScreenRecordingConsentRequired
            | Self::CapturePrivacyIncomplete(_)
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
            | Self::InvalidExpectation(_)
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
            | Self::MenuItemNotFound
            | Self::AmbiguousMenuItem
            | Self::MenuItemNotCommand
            | Self::MenuItemProtected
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
            | Self::SystemOutcomeUnknown(_)
            | Self::TypeTextOutcomeUnknown
            | Self::SubstitutionRestoreUnconfirmed
            | Self::SuccessorInterrupted(_)
            | Self::InputInterrupted
            | Self::AppTerminatedDuringInput
            | Self::PhysicalInputInterrupted(_)
            | Self::PointerWarpFailed(_) => Outcome::Unknown,
            Self::ForegroundPointerPreparation(_) => Outcome::Unknown,
            Self::Remote { outcome, .. } => *outcome,
            Self::Structured { details, .. } => {
                if details["outcome"] == "unknown" {
                    Outcome::Unknown
                } else {
                    Outcome::Refused
                }
            }
            Self::CancelledBeforeDispatch | Self::CaptureCancelled => Outcome::Cancelled,
            Self::TimeoutBeforeDispatch | Self::CaptureTimeout => Outcome::Timeout,
            Self::CancelledAfterDispatch | Self::TimeoutAfterDispatch => Outcome::Unknown,
            _ => Outcome::Error,
        }
    }
}

impl EngineError {
    pub fn details(&self) -> Option<&serde_json::Value> {
        match self {
            Self::Structured { details, .. } => Some(details),
            _ => None,
        }
    }
}
