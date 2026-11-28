#[cfg(not(target_os = "macos"))]
mod native {
    pub(super) fn application_inventory(_control:&super::RequestControl,_probe:Option<super::ApplicationInventoryProbe>)->Result<super::ApplicationInventory,super::EngineError>{Err(super::EngineError::UnsupportedPlatform)}
    pub(super) fn diagnostic_raise()->Result<(),super::EngineError>{Err(super::EngineError::UnsupportedPlatform)}
    pub(super) fn publish_interface_policy() -> Result<(), super::EngineError> { Err(super::EngineError::UnsupportedPlatform) }
    pub(super) fn focused_target_id(_state:&super::StoredObservation,_control:&super::RequestControl)->Result<String,super::EngineError>{Err(super::EngineError::UnsupportedPlatform)}
    pub(super) fn focused_type_target_id(_state:&super::StoredObservation,_control:&super::RequestControl)->Result<String,super::EngineError>{Err(super::EngineError::UnsupportedPlatform)}
    pub(super) fn warm_input_policy(_app:&super::RunningApplication,_control:&super::RequestControl)->Result<(),super::EngineError>{Err(super::EngineError::UnsupportedPlatform)}
    pub(crate) struct DesktopSpaceBaseline;
    pub(crate) struct DesktopSpaceRestore;
    pub(crate) fn desktop_focus_baseline() -> Option<DesktopSpaceBaseline> { None }
    pub(crate) fn capture_guard_space() -> Option<super::focus::SpaceCheckpoint> { None }
    impl super::focus::CapturedSpace for DesktopSpaceBaseline {
        fn owner_pid(&self) -> i32 { 0 }
        fn changed(&self) -> bool { false }
        fn restore(&self) -> bool { false }
    }
    impl DesktopSpaceBaseline {
        pub(crate) fn window_id(&self) -> u32 { 0 }
        pub(crate) fn input_unchanged(&self) -> bool { false }
        pub(crate) fn original_restore(&self) -> DesktopSpaceRestore { DesktopSpaceRestore }
        pub(crate) fn after_owned_input(&self, _verify: impl FnOnce() -> bool) -> Option<DesktopSpaceRestore> { None }
    }
    impl DesktopSpaceRestore {
        pub(crate) fn run(self) -> (bool, &'static str) { (false, "unsupported") }
    }
    pub(super) fn coordinate_window_at_point(_state:&super::StoredObservation,_x:f64,_y:f64,_window_id:Option<u32>,_visible:bool)->Result<super::ObservedWindow,super::EngineError>{Err(super::EngineError::UnsupportedPlatform)}
    pub(super) fn secondary_action(
        _state: &super::StoredObservation,
        _options: &super::SecondaryActionOptions,
        _consume: impl FnOnce() -> Result<(), super::EngineError>,
    ) -> Result<super::ActionResult, super::EngineError> {
        Err(super::EngineError::UnsupportedPlatform)
    }
    pub(super) fn precise_scroll(
        _state: &super::StoredObservation,
        _options: &super::ScrollToOptions,
        _consume: impl FnOnce() -> Result<(), super::EngineError>,
        _checkpoint: impl FnMut() -> Result<(), super::EngineError>,
    ) -> Result<super::ActionResult, super::EngineError> {
        Err(super::EngineError::UnsupportedPlatform)
    }
    pub(super) fn context_menu(
        _state: &super::StoredObservation,
        _options: &super::ContextMenuOptions,
        _previous: Option<HardwarePointerPosition>,
        _expect: impl Fn(HardwarePointerPosition),
        _consume: impl FnOnce() -> Result<(), super::EngineError>,
        _checkpoint: impl FnMut() -> Result<(), super::EngineError>,
    ) -> Result<super::ActionResult, super::EngineError> {
        Err(super::EngineError::UnsupportedPlatform)
    }
    pub(super) fn contract_surfaces(
        _pid: i32,
        _control: &super::RequestControl,
    ) -> Result<Vec<serde_json::Value>, super::EngineError> {
        Err(super::EngineError::UnsupportedPlatform)
    }
    pub(super) fn contract_element(
        _id: &str,
        _pid: i32,
        _read_value: bool,
        _control: &super::RequestControl,
    ) -> Result<serde_json::Value, super::EngineError> {
        Err(super::EngineError::UnsupportedPlatform)
    }
    pub(super) fn prepare_start(
        _options: &super::StartAppOptions,
        _control: &super::RequestControl,
    ) -> Result<super::app_lifecycle::StartPlan, super::EngineError> {
        Err(super::EngineError::UnsupportedPlatform)
    }
    pub(super) fn start_application(
        _plan: &super::app_lifecycle::StartPlan,
        _control: &super::RequestControl,
        _checkpoint: impl Fn() -> Result<(), super::EngineError>,
        _launched: impl Fn(&super::RunningApplication),
    ) -> Result<super::system::AppIdentity, super::EngineError> {
        Err(super::EngineError::UnsupportedPlatform)
    }
    pub(super) fn place_start_windows(
        _app: &super::RunningApplication,
        _display_id: u32,
        _seen: &mut std::collections::HashSet<u32>,
        _control: &super::RequestControl,
        _checkpoint: &impl Fn() -> Result<(), super::EngineError>,
        _intervention: &super::InterventionStatus,
    ) -> Result<Vec<u32>, super::EngineError> {
        Err(super::EngineError::UnsupportedPlatform)
    }
    pub(super) fn quit_application(
        _options: &super::QuitAppOptions,
        _app: &super::RunningApplication,
        _control: &super::RequestControl,
        _checkpoint: impl Fn() -> Result<(), super::EngineError>,
        _exit_checkpoint: impl Fn() -> Result<(), super::EngineError>,
    ) -> Result<serde_json::Value, super::EngineError> {
        Err(super::EngineError::UnsupportedPlatform)
    }

    pub(super) fn structured_pending_prompt(
        _target: &super::RunningApplication,
    ) -> Option<serde_json::Value> {
        None
    }
    pub(super) fn visible_automation_prompts() -> Vec<serde_json::Value> {
        Vec::new()
    }
    pub(super) fn structured_bundle_info(
        _path: &std::path::Path,
    ) -> Result<serde_json::Value, super::EngineError> {
        Err(super::EngineError::UnsupportedPlatform)
    }
    pub(super) fn structured_bundle_path(
        _identity: &str,
    ) -> Result<std::path::PathBuf, super::EngineError> {
        Err(super::EngineError::UnsupportedPlatform)
    }
    pub(super) fn structured_target(
        _identity: &str,
    ) -> Result<(super::RunningApplication, std::path::PathBuf, Vec<String>), super::EngineError>
    {
        Err(super::EngineError::UnsupportedPlatform)
    }
    pub(super) fn structured_authorize_installed(
        _app: &super::RunningApplication,
    ) -> Result<(), super::EngineError> {
        Err(super::EngineError::UnsupportedPlatform)
    }
    pub(super) fn structured_automation_prompt() -> bool {
        false
    }
    pub(super) fn settings_domain() -> String {
        "dev.novnski.macos-computer-use.worker".into()
    }
    pub(super) fn input_runtime_status() -> Result<serde_json::Value, super::EngineError> {
        Err(super::EngineError::UnsupportedPlatform)
    }
    pub(super) struct NativeWaitObserver;
    impl NativeWaitObserver {
        pub(super) fn drain(
            &self,
        ) -> Result<Vec<super::compatibility_wait::NativeWaitEvent>, super::EngineError> {
            Err(super::EngineError::UnsupportedPlatform)
        }
        pub(super) fn stop(&self) -> bool {
            true
        }
    }
    pub(super) fn wait_observer_counts() -> (usize, usize) {
        (0, 0)
    }
    pub(super) fn wait_workspace_observer_count() -> usize {
        0
    }
    pub(super) fn is_qt_app(_app: &super::RunningApplication) -> bool {
        false
    }
    pub(super) fn wait_observer(
        _app: Option<&super::RunningApplication>,
        _baseline: &[super::ObservedElement],
        _conditions: &[super::CompatibilityWaitCondition],
        _control: &super::RequestControl,
    ) -> Result<NativeWaitObserver, super::EngineError> {
        Err(super::EngineError::UnsupportedPlatform)
    }
    pub(super) fn browser_blocked_sites() -> Result<Vec<String>, super::EngineError> {
        Err(super::EngineError::UnsupportedPlatform)
    }
    pub(super) fn system_resolve_target(
        _target: &super::AppTarget,
    ) -> Result<super::RunningApplication, super::EngineError> {
        Err(super::EngineError::UnsupportedPlatform)
    }
    pub(super) fn system_resolve_quit_target(
        _target: &super::AppTarget,
        _protected_pids: &[i32],
    ) -> Result<super::RunningApplication, super::EngineError> {
        Err(super::EngineError::UnsupportedPlatform)
    }
    pub(super) fn late_app_identity(
        _app: &super::RunningApplication,
    ) -> Result<super::system::AppIdentity, super::EngineError> {
        Err(super::EngineError::UnsupportedPlatform)
    }
    pub(super) fn validate_late_app_identity(
        _expected: &super::system::AppIdentity,
    ) -> Result<(), super::EngineError> {
        Err(super::EngineError::UnsupportedPlatform)
    }
    pub(super) fn take_window_read_gap(_pid: i32) -> Option<serde_json::Value> {
        None
    }
    pub(super) fn system_read(
        _options: &super::SystemReadOptions,
        _control: &super::RequestControl,
    ) -> Result<
        (
            super::SystemSnapshot,
            Option<super::system::AppIdentity>,
            Option<super::system::LaunchIdentity>,
        ),
        super::EngineError,
    > {
        Err(super::EngineError::UnsupportedPlatform)
    }
    pub(super) fn system_action(
        _authority: &super::system::SystemAuthority,
        _action: &super::SystemAction,
        _control: &super::RequestControl,
        _consume: impl FnOnce(bool) -> Result<(), super::EngineError>,
        _checkpoint: impl Fn() -> Result<(), super::EngineError>,
        _launched: impl Fn(&super::RunningApplication),
    ) -> Result<super::SystemActionResult, super::EngineError> {
        Err(super::EngineError::UnsupportedPlatform)
    }
    use std::{
        collections::HashSet,
        time::{Duration, Instant},
    };

    use super::{
        ActionResult, ApplicationSnapshot, BlockerSnapshot, CaptureOptions, ClickOptions,
        Distraction, DragOptions, EngineError, EngineSnapshot, InsertTextOptions, KeyDelivery,
        MovePointerOptions, Observation, ObserveOptions, ObservedAction, Permissions,
        RequestControl, RunningApplication, ScreenCapture, ScrollOptions, SelectTextOptions,
        StoredObservation, TypeTextOptions,
    };

    pub(super) fn resolve_headless_browser(
        _pid: i32,
    ) -> Result<super::RunningApplication, EngineError> {
        Err(EngineError::UnsupportedPlatform)
    }

    pub(super) fn resolve_target(
        _target: &super::AppTarget,
    ) -> Result<super::RunningApplication, EngineError> {
        Err(EngineError::UnsupportedPlatform)
    }

    pub(super) fn resolve_blocker_target(
        _target: &super::AppTarget,
    ) -> Result<RunningApplication, EngineError> {
        Err(EngineError::UnsupportedPlatform)
    }

    pub(super) fn blocker_snapshot(
        _target: Option<RunningApplication>,
        _limit: usize,
        _max_depth: usize,
        _observation_id: String,
        _ttl: Duration,
        _control: Option<&RequestControl>,
    ) -> Result<BlockerSnapshot, EngineError> {
        Err(EngineError::UnsupportedPlatform)
    }

    pub(super) fn on_screen_window_ids() -> HashSet<u32> {
        HashSet::new()
    }

    pub(super) fn process_terminated(_pid: i32) -> bool {
        true
    }

    pub(super) fn foreign_window_distractions(
        _target_pid: i32,
        _baseline: &HashSet<u32>,
        _flagged: &HashSet<u32>,
    ) -> (Vec<Distraction>, Vec<u32>) {
        (Vec::new(), Vec::new())
    }

    pub fn snapshot() -> Result<EngineSnapshot, EngineError> {
        Err(EngineError::UnsupportedPlatform)
    }

    pub fn permissions() -> Permissions {
        Permissions {
            accessibility: false,
            screen_recording: false,
            passive: true,
            screen_capture: super::CaptureConsentStatus::default(),
            automation_prompt: super::AutomationPromptDefault::Never,
        }
    }

    pub fn permissions_with_confirmation() -> Permissions {
        permissions()
    }

    pub fn applications() -> Result<ApplicationSnapshot, EngineError> {
        Err(EngineError::UnsupportedPlatform)
    }

    pub fn observe(
        _options: &ObserveOptions,
        _observation_id: String,
        _ttl: Duration,
        _control: Option<&super::RequestControl>,
    ) -> Result<Observation, EngineError> {
        Err(EngineError::UnsupportedPlatform)
    }

    pub fn observe_successor(
        _options: &ObserveOptions,
        _observation_id: String,
        _ttl: Duration,
        _control: Option<&super::RequestControl>,
        _deadline: std::time::Instant,
        _prior_elements: &[super::ObservedElement],
    ) -> Result<(Observation, bool), EngineError> {
        Err(EngineError::UnsupportedPlatform)
    }

    pub fn capture(
        _options: &CaptureOptions,
        _control: &RequestControl,
    ) -> Result<ScreenCapture, EngineError> {
        Err(EngineError::UnsupportedPlatform)
    }

    pub fn capture_display(
        _options: &super::DisplayCaptureOptions,
        _control: &RequestControl,
        _require_operator: impl Fn(&RunningApplication) -> Result<(), EngineError>,
    ) -> Result<super::DisplayCapture, EngineError> {
        Err(EngineError::UnsupportedPlatform)
    }

    pub fn perform_action(
        _state: &StoredObservation,
        _element_id: &str,
        _action: ObservedAction,
        _consume: impl FnOnce() -> Result<(), EngineError>,
    ) -> Result<ActionResult, EngineError> {
        Err(EngineError::UnsupportedPlatform)
    }

    #[allow(clippy::too_many_arguments)]
    pub(super) fn press_key_for_target(_state:&super::StoredObservation,_key:&str,_duration_ms:u64,_delivery:super::KeyDelivery,_expected:Option<&str>,_consume:impl FnOnce()->Result<(),super::EngineError>,_checkpoint:impl FnMut()->Result<(),super::EngineError>)->Result<super::ActionResult,super::EngineError>{Err(super::EngineError::UnsupportedPlatform)}
    pub fn press_key(
        _state: &StoredObservation,
        _key: &str,
        _duration_ms: u64,
        _delivery: KeyDelivery,
        _consume: impl FnOnce() -> Result<(), EngineError>,
        _checkpoint: impl FnMut() -> Result<(), EngineError>,
    ) -> Result<ActionResult, EngineError> {
        Err(EngineError::UnsupportedPlatform)
    }

    pub(super) struct PreparedMenuKey;

    pub(super) struct PreparedMenuCommand;

    pub(super) fn list_app_menu(
        _app: &RunningApplication,
        _options: &super::MenuListOptions,
        _deadline: Instant,
        _checkpoint: impl FnMut() -> Result<(), EngineError>,
    ) -> Result<super::MenuListing, EngineError> {
        Err(EngineError::UnsupportedPlatform)
    }

    pub(super) fn prepare_menu_command(
        _app: &RunningApplication,
        _path: &[String],
        _deadline: Instant,
        _checkpoint: impl FnMut() -> Result<(), EngineError>,
    ) -> Result<PreparedMenuCommand, EngineError> {
        Err(EngineError::UnsupportedPlatform)
    }

    pub(super) fn revalidate_menu_command(
        _prepared: PreparedMenuCommand,
        _deadline: Instant,
        _checkpoint: impl FnMut() -> Result<(), EngineError>,
    ) -> Result<PreparedMenuCommand, EngineError> {
        Err(EngineError::UnsupportedPlatform)
    }

    pub(super) fn press_prepared_menu_command(
        _prepared: PreparedMenuCommand,
        _checkpoint: impl FnMut() -> Result<(), EngineError>,
    ) -> Result<ActionResult, EngineError> {
        Err(EngineError::UnsupportedPlatform)
    }

    pub(super) fn prepare_menu_key(
        _app: &super::RunningApplication,
        _key: &str,
        _checkpoint: impl FnMut() -> Result<(), EngineError>,
    ) -> Result<PreparedMenuKey, EngineError> {
        Err(EngineError::UnsupportedPlatform)
    }

    pub(super) fn press_prepared_menu_key(
        _prepared: PreparedMenuKey,
        _before_dispatch: impl FnOnce() -> Result<(), EngineError>,
    ) -> Result<ActionResult, EngineError> {
        Err(EngineError::UnsupportedPlatform)
    }

    pub fn click(
        _state: &StoredObservation,
        _options: &ClickOptions,
        _previous_pointer: Option<HardwarePointerPosition>,
        _expect_pointer: impl Fn(HardwarePointerPosition),
        _consume: impl FnOnce() -> Result<(), EngineError>,
        _checkpoint: impl FnMut() -> Result<(), EngineError>,
    ) -> Result<ActionResult, EngineError> {
        Err(EngineError::UnsupportedPlatform)
    }

    pub fn move_pointer(
        _state: &StoredObservation,
        _options: &MovePointerOptions,
        _previous_pointer: Option<HardwarePointerPosition>,
        _expect_pointer: impl Fn(HardwarePointerPosition),
        _consume: impl FnOnce() -> Result<(), EngineError>,
        _checkpoint: impl FnMut() -> Result<(), EngineError>,
    ) -> Result<ActionResult, EngineError> {
        Err(EngineError::UnsupportedPlatform)
    }

    pub fn scroll(
        _state: &StoredObservation,
        _options: &ScrollOptions,
        _previous_pointer: Option<HardwarePointerPosition>,
        _expect_pointer: impl Fn(HardwarePointerPosition),
        _consume: impl FnOnce() -> Result<(), EngineError>,
        _checkpoint: impl FnMut() -> Result<(), EngineError>,
    ) -> Result<ActionResult, EngineError> {
        Err(EngineError::UnsupportedPlatform)
    }

    pub fn drag(
        _state: &StoredObservation,
        _options: &DragOptions,
        _previous_pointer: Option<HardwarePointerPosition>,
        _expect_pointer: impl Fn(HardwarePointerPosition),
        _consume: impl FnOnce() -> Result<(), EngineError>,
        _checkpoint: impl FnMut() -> Result<(), EngineError>,
    ) -> Result<ActionResult, EngineError> {
        Err(EngineError::UnsupportedPlatform)
    }

    pub(super) struct HardwarePointerPosition {
        pub x: f64,
        pub y: f64,
    }

    pub(super) fn hardware_pointer_location() -> Result<HardwarePointerPosition, EngineError> {
        Err(EngineError::UnsupportedPlatform)
    }

    pub fn set_value(
        _state: &StoredObservation,
        _element_id: &str,
        _text: &str,
        _consume: impl FnOnce() -> Result<(), EngineError>,
        _checkpoint: impl FnMut() -> Result<(), EngineError>,
    ) -> Result<ActionResult, EngineError> {
        Err(EngineError::UnsupportedPlatform)
    }

    pub fn select_text(
        _state: &StoredObservation,
        _options: &SelectTextOptions,
        _consume: impl FnOnce() -> Result<(), EngineError>,
    ) -> Result<ActionResult, EngineError> {
        Err(EngineError::UnsupportedPlatform)
    }

    pub fn insert_text(
        _state: &StoredObservation,
        _options: &InsertTextOptions,
        _consume: impl FnOnce() -> Result<(), EngineError>,
    ) -> Result<ActionResult, EngineError> {
        Err(EngineError::UnsupportedPlatform)
    }

    pub(super) struct SendPreparedTypeText;

    pub(super) fn prepare_type_text(
        _state: &StoredObservation,
        _options: &TypeTextOptions,
    ) -> Result<SendPreparedTypeText, EngineError> {
        Err(EngineError::UnsupportedPlatform)
    }

    pub(super) fn execute_type_text(
        _state: &StoredObservation,
        _options: &TypeTextOptions,
        _prepared: SendPreparedTypeText,
        _before_dispatch: impl FnMut() -> Result<(), EngineError>,
        _consume: impl FnOnce() -> Result<(), EngineError>,
        _checkpoint: impl FnMut() -> Result<(), EngineError>,
    ) -> Result<ActionResult, EngineError> {
        Err(EngineError::UnsupportedPlatform)
    }
}
