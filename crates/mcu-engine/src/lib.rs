//! Typed native engine boundary shared by the future GPUI app and external transports.
//!
//! Permission probes never request a grant and app discovery never activates an application. The
//! first migration mutation is a deliberately narrow, observation-gated AXPress; every broader
//! input, consent and uncertain-outcome contract remains owned by Swift until its own E2E gate.

use std::{
    collections::{HashMap, VecDeque},
    sync::{
        Arc, Mutex, MutexGuard,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};

use mcu_protocol::{Outcome, TraceContext};
use mcu_telemetry::{SafeLabel, Telemetry};
use serde::{Deserialize, Serialize};
use thiserror::Error;
use uuid::Uuid;

mod action_contract;
mod action_lock;
mod action_lock_health;
mod action_lock_identity;
mod app_inventory;
mod batch_progress;
mod capabilities;
pub use batch_progress::{BatchProgress, BatchStepKind};
mod exception_boundary;
mod health;
mod safe_json;
pub use health::{ActiveRequestStatus, Diagnostic, DiagnosticReply, MainQueueJob, WorkerHealth};
mod saved_workflow;
mod teach;
mod teach_panel;
mod workflow_budget;
pub use saved_workflow::SavedWorkflowRequest;
pub use teach::TeachRequest;
pub use teach_panel::TeachPanelRequest;
pub use workflow_budget::workflow_request_budget_ms;
mod app_activation;
mod app_lifecycle;
mod contract_expectation;
mod lifecycle;
pub use action_contract::{ActionContractOptions, CommonActionOptions};
pub use app_inventory::{
    ApplicationInventory, ApplicationInventoryActivationPolicy, ApplicationInventoryDecision,
    ApplicationInventoryDiagnostic, ApplicationInventoryEntry, ApplicationInventoryExceptionPhase,
    ApplicationInventoryKind, ApplicationInventoryProbe, ApplicationListItem, ApplicationRowShape,
    ApplicationRows, ApplicationRowsRequest, JsApplicationListItem,
};
pub use app_lifecycle::{QuitAppOptions, StartAppOptions};
pub use lifecycle::{LifecycleRequest, LifecycleStatus};
mod process_owner;
mod recovery_attestation;
mod recovery_snapshot;
pub use process_owner::{
    ProcessOwnerEvent, ProcessOwnerIdentity, ProcessOwnerWatch, process_owner_identity,
};
mod session_resources;
pub use session_resources::{
    SessionResourceKind, SessionResourcePhase, SessionResourceRecovery, SessionResourceRequest,
    SessionResourceStatus,
};
mod service_session_owner;
mod service_session_resources;
mod session_leases;
mod session_resource_state;
mod structured;
pub use structured::StructuredOptions;
mod private_engine;
mod transport;
pub use private_engine::{
    PrivateEngineConfiguration, PrivateEngineMode, private_engine_configuration,
};
pub use transport::{DEFAULT_ENGINE_FRAME_BYTES, EngineSocketClient, EngineSocketHost};
pub fn default_engine_socket() -> std::path::PathBuf {
    std::path::PathBuf::from(std::env::var_os("HOME").unwrap_or_default())
        .join("Library/Caches/macos-computer-use/rust-engine/control.sock")
}
pub fn engine_socket_identity(path: &std::path::Path) -> Result<String, EngineError> {
    #[cfg(unix)]
    {
        use std::{
            hash::{Hash, Hasher},
            os::unix::fs::{FileTypeExt, MetadataExt},
        };
        let path = path
            .canonicalize()
            .map_err(|error| EngineError::Transport(error.to_string()))?;
        let metadata = path
            .metadata()
            .map_err(|error| EngineError::Transport(error.to_string()))?;
        if !metadata.file_type().is_socket() {
            return Err(EngineError::Transport(
                "engine endpoint is not a socket".into(),
            ));
        }
        let mut hash = std::collections::hash_map::DefaultHasher::new();
        path.hash(&mut hash);
        (metadata.dev(), metadata.ino()).hash(&mut hash);
        Ok(format!("engine-{:016x}", hash.finish()))
    }
    #[cfg(not(unix))]
    {
        let _ = path;
        Err(EngineError::UnsupportedPlatform)
    }
}
pub fn interface_settings_domain() -> String {
    native::settings_domain()
}
pub fn refresh_interface_settings() -> Result<(), EngineError> {
    native::publish_interface_policy()
}
mod activity_feedback;
mod activity_power;
mod activity_types;
mod operator_ui;
mod presentation;
pub use activity_power::KeepAwakeStatus;
pub use operator_ui::OperatorUiRequest;
pub use presentation::{
    ActivityEntry, ActivityTask, activity_entry_json, activity_timestamp, activity_today_ms, now_ms,
};
mod operator;
pub use operator::{OperatorCommand, OperatorStatus, StoppedTargetStatus};
mod focus;
mod focus_api;
pub use focus::{FocusGuardEvent, FocusGuardStatus, FocusTargetStatus};
pub use focus_api::FocusGuardOptions;
mod foreground;
mod foreground_policy;
pub use foreground_policy::{ForegroundMode, ForegroundPolicyStatus};
mod blockers;
mod browser_policy;
mod clipboard;
mod clipboard_process;
mod clipboard_types;
pub use clipboard_process::{clipboard_child, clipboard_runtime_status};
pub use clipboard_types::{
    ClipboardEntry, ClipboardItem, ClipboardOperation, ClipboardOptions, ClipboardResult,
};
mod compatibility_input;
mod compatibility_wait;
#[cfg(target_os = "macos")]
mod native_clipboard;
pub use compatibility_input::{
    BackgroundModifier, CompatibilityActionOptions, CompatibilityOperation, InputTarget,
    PasteFormat, PasteResult,
};
pub use compatibility_wait::{
    CompatibilityWaitCondition, CompatibilityWaitOptions, CompatibilityWaitResult, WaitMatch,
    WaitMode,
};
mod pasteboard_lease;
pub use blockers::{
    Blocker, BlockerOptions, BlockerScanStatus, BlockerSnapshot, app_blockers, settings_bundle,
};
pub use browser_policy::BrowserPolicy;
pub use pasteboard_lease::clipboard_lease_child;
mod desktop;
pub use desktop::{
    AGENT_DESK_RELEASE_AVAILABLE, AgentDeskAction, AgentDeskOptions, DesktopActionOptions,
    DesktopMenuAction, DesktopMenuOperation, DesktopMenuRoute, DesktopReadOptions,
};
mod windows;
pub use windows::{ObservedWindow, WindowBounds};
mod system;
pub use system::{
    SystemAction, SystemActionOptions, SystemActionResult, SystemDisplay, SystemFrontmost,
    SystemReadOptions, SystemSnapshot, SystemWindow,
};
mod search;
pub use search::{SearchCounts, SearchQuery, search_interactive};
mod observation;
pub use observation::{
    AppUnresponsiveStatus, Observation, ObservationAuthorityMode, ObserveOptions,
    WebAccessibilityStatus,
};
mod distractions;
pub use distractions::Distraction;
mod ax_quality;
mod capture;
mod capture_artifacts;
mod operator_capture_preview;
pub use operator_capture_preview::ActivityPreview;
mod capture_artifact_runtime;
pub use capture_artifact_runtime::CaptureSourceBinding;
mod capture_artifact_client;
mod capture_artifact_transport;
mod perception;
#[cfg(target_os = "macos")]
mod perception_native;
mod perception_state;
pub use perception::{
    DisplayExcluded, DisplayImageWindow, ImageOptions, ImageSize, MarkOptions, MarksResult,
    OcrCaptureGeometry, OcrLine, OcrResult, OcrWord, PerceptionImage, PerceptionOptions,
    PerceptionResult, RedactionReport, TextReadOptions, VisualMark, ZoomOptions,
};
mod recording;
pub use recording::{RecordingOptions, RecordingStatus};
#[cfg(target_os = "macos")]
mod termination;
#[cfg(target_os = "macos")]
pub use termination::{install_graceful_termination, termination_requested};
mod capture_consent;
mod permission_simulation;
pub use permission_simulation::simulated_missing_grants;
mod capture_operator;
pub use capture_operator::{CaptureLifecycleStatus, CapturePrivacySetting, OperatorModalGuard};
mod startup_admission;
pub use startup_admission::{
    EngineStartupAdmission, StartupAdmissionEvidence, acquire_engine_startup_admission,
};
pub mod substitutions;
pub use capture::{CaptureDisplay, CaptureOptions, ScreenCapture};
pub use capture_artifact_transport::{
    CaptureArtifactDiagnostic, CaptureArtifactOperation, CaptureArtifactResult,
};
pub use capture_artifacts::{
    ArtifactFileIdentity, CaptureArtifact, CaptureArtifactLease, CaptureArtifactStatus,
    CaptureArtifactStore, read_capture_artifact,
};
mod display_capture;
pub use capture_consent::{
    AutomationPromptDefault, CaptureConsentOutcome, CaptureConsentStatus, CaptureProbeResult,
    CapturePromptState, CaptureUserChoice, Permissions,
};
pub use display_capture::{DisplayCapture, DisplayCaptureOptions, DisplayCaptureWindow};

const DEFAULT_OBSERVATION_TTL: Duration = Duration::from_secs(60);
const MAX_ACTIVE_OBSERVATIONS: usize = 64;
const MAX_RETIRED_OBSERVATIONS: usize = 256;
const OBSERVATION_BUDGET: Duration = Duration::from_secs(15);
const VALIDATION_BUDGET: Duration = Duration::from_secs(3);
const AX_READ_TIMEOUT: Duration = Duration::from_secs(1);

include!("request_control.inc.rs");

include!("service_protocol.inc.rs");

include!("engine_types.inc.rs");

// Cohesive implementation fragments stay below the repository's authored-file token ceiling while
// sharing this crate's typed boundary. They are include fragments, not separate public APIs.
include!("store.inc.rs");
include!("workflow_types.inc.rs");
include!("engine_error.inc.rs");
include!("store_effect.inc.rs");
include!("service_trait.inc.rs");
include!("service_public.inc.rs");
include!("service_state.inc.rs");
include!("service_focus.inc.rs");
include!("service_focus_annotation.inc.rs");
include!("service_system.inc.rs");
include!("service_health.inc.rs");
include!("service_dispatch.inc.rs");
include!("service_action_contract.inc.rs");
include!("service_foreground_auto.inc.rs");
include!("service_contract_lease.inc.rs");
include!("service_contract_lease_report.inc.rs");
include!("service_contract_expectation.inc.rs");
include!("service_lifecycle.inc.rs");
include!("service_launch_placement.inc.rs");
include!("service_lifecycle_quit.inc.rs");
include!("service.inc.rs");
include!("service_type_text.inc.rs");
include!("service_telemetry.inc.rs");
include!("service_outcome.inc.rs");
include!("service_metadata.inc.rs");
include!("service_observation.inc.rs");
include!("service_display_capture.inc.rs");
include!("service_perception.inc.rs");
include!("service_perception_display.inc.rs");
include!("service_worker_permissions.inc.rs");
include!("service_successor_worker.inc.rs");
include!("service_distractions.inc.rs");
include!("service_blockers.inc.rs");
include!("service_keys.inc.rs");
include!("service_menus.inc.rs");
include!("service_ax_primitives.inc.rs");
include!("service_pointer.inc.rs");
include!("service_compatibility_input.inc.rs");
include!("service_accessible_click.inc.rs");
include!("service_compatibility_keys.inc.rs");
include!("service_rich_paste.inc.rs");
include!("service_compatibility_wait.inc.rs");
include!("service_waits.inc.rs");
include!("service_workflows.inc.rs");
include!("service_native_batch.inc.rs");
include!("service_native_batch_helpers.inc.rs");
include!("service_batch_resize.inc.rs");
include!("native_batch_validation.inc.rs");
include!("native_batch_completion.inc.rs");

#[cfg(target_os = "macos")]
mod intervention {
    include!("native_intervention.inc.rs");
}

#[cfg(not(target_os = "macos"))]
mod intervention {
    include!("unsupported_intervention.inc.rs");
}

#[cfg(target_os = "macos")]
mod native {
    include!("native_base.inc.rs");
    include!("native_diagnostic.inc.rs");
    include!("native_desktop.inc.rs");
    include!("native_desktop_ax.inc.rs");
    include!("native_desktop_dock.inc.rs");
    include!("native_desktop_menus.inc.rs");
    include!("native_desktop_menu_action.inc.rs");
    include!("native_desktop_topology.inc.rs");
    include!("native_desktop_placement.inc.rs");
    include!("native_desktop_focus.inc.rs");
    include!("native_desk_display.inc.rs");
    include!("native_desk_lifecycle.inc.rs");
    include!("native_desk_ax.inc.rs");
    include!("native_desk_windows.inc.rs");
    include!("native_desk_journal.inc.rs");
    include!("native_system_reads.inc.rs");
    include!("native_system_read_gap.inc.rs");
    include!("native_structured.inc.rs");
    include!("native_structured_prompt.inc.rs");
    include!("native_system_window_metadata.inc.rs");
    include!("native_system_placement.inc.rs");
    include!("native_system_launch.inc.rs");
    include!("native_contract_expectation.inc.rs");
    include!("native_lifecycle_resolve.inc.rs");
    include!("native_lifecycle_start.inc.rs");
    include!("native_lifecycle_quit.inc.rs");
    include!("native_system_actions.inc.rs");
    include!("native_system_confirmation.inc.rs");
    include!("native_system_window_states.inc.rs");
    include!("native_fullscreen_frames.inc.rs");
    include!("native_keys.inc.rs");
    include!("native_menus.inc.rs");
    include!("native_menu_reads.inc.rs");
    include!("native_menu_commands.inc.rs");
    include!("native_pointer.inc.rs");
    include!("native_pointer_target.inc.rs");
    include!("native_hover.inc.rs");
    include!("native_pointer_window.inc.rs");
    include!("native_input_status.inc.rs");
    include!("native_pointer_routes.inc.rs");
    include!("native_input_policy_modules.inc.rs");
    include!("native_coordinate_pointer.inc.rs");
    include!("native_click_modifiers.inc.rs");
    include!("native_scroll.inc.rs");
    include!("native_scroll_effect.inc.rs");
    include!("native_drag.inc.rs");
    include!("native_drag_effect.inc.rs");
    include!("native_actions.inc.rs");
    include!("native_action_windows.inc.rs");
    include!("native_batch_resize.inc.rs");
    include!("native_ax_precision_common.inc.rs");
    include!("native_slider.inc.rs");
    include!("native_ax_precision_geometry.inc.rs");
    include!("native_ax_precision_scroll.inc.rs");
    include!("native_ax_precision_reveal.inc.rs");
    include!("native_context_menu.inc.rs");
    include!("native_context_menu_reads.inc.rs");

    include!("native_structural_identity.inc.rs");
    include!("native_select_all.inc.rs");
    include!("native_type_text.inc.rs");
    include!("native_rich_paste.inc.rs");
    include!("native_markdown_paste.inc.rs");
    include!("native_type_text_routes.inc.rs");
    include!("native_foreground_auto.inc.rs");
    include!("native_type_text_key_plan.inc.rs");
    include!("native_type_text_key_focus.inc.rs");
    include!("native_type_text_key_recheck.inc.rs");
    include!("native_type_text_key_dispatch.inc.rs");
    include!("native_type_text_keys.inc.rs");
    include!("native_type_text_key_flow.inc.rs");
    include!("native_type_text_reads.inc.rs");
    include!("native_capture.inc.rs");
    include!("native_display_capture.inc.rs");
    include!("native_display_selection.inc.rs");
    include!("native_display_composition.inc.rs");
    include!("native_capture_jobs.inc.rs");
    include!("native_sck_capture.inc.rs");
    include!("native_stream_capture.inc.rs");
    include!("native_capture_probe.inc.rs");
    include!("native_permission_metadata.inc.rs");
    include!("native_capture_privacy.inc.rs");
    include!("native_perception_policy.inc.rs");
    include!("native_capture_consent.inc.rs");
    include!("native_capture_operator.inc.rs");
    include!("native_recording_policy.inc.rs");
    include!("native_capture_confirmation_probe.inc.rs");
    include!("native_policy.inc.rs");
    include!("native_browser_policy.inc.rs");
    include!("native_blockers.inc.rs");
    include!("native_blocker_context.inc.rs");
    include!("native_modal_gate.inc.rs");
    include!("native_distractions.inc.rs");
    include!("native_settings_blockers.inc.rs");
    include!("native_read_budget.inc.rs");
    include!("native_chromium_accessibility.inc.rs");
    include!("native_observation_roots.inc.rs");
    include!("native_observation.inc.rs");
    include!("native_app_inventory.inc.rs");
    include!("native_qt_apps.inc.rs");
    include!("native_wait_observer.inc.rs");
    include!("native_pair_monitor.inc.rs");
    include!("native_wait_workspace.inc.rs");
}

include!("unsupported.inc.rs");
