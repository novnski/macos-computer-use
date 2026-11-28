#[derive(Clone)]
pub struct LocalEngine {
    health: Arc<health::HealthState>,
    capture_artifacts: Arc<capture_artifact_runtime::CaptureArtifactRuntime>,
    structured: Arc<structured::Registry>,
    presentation: Arc<presentation::Presentation>,
    workflows: Arc<saved_workflow::WorkflowRegistry>,
    teach: Arc<teach_panel::TeachState>,
    launch_placements: Arc<Mutex<app_lifecycle::LaunchPlacementRegistry>>,
    launch_waits: Arc<Mutex<HashMap<String, LaunchWaitSlot>>>,
    telemetry: Telemetry,
    observations: Arc<Mutex<ObservationStore>>,
    interventions: Arc<intervention::InterventionMonitor>,
    operator: Arc<operator::OperatorState>,
    focus_guard: Arc<focus::FocusGuard>,
    foreground_policy: Arc<foreground_policy::ForegroundPolicy>,
    distractions: Arc<distractions::DistractionTracker>,
    recordings: Arc<recording::RecordingRegistry>,
    perception: Arc<Mutex<perception_state::PerceptionState>>,
    capture_admission: Arc<capture_operator::CaptureAdmission>,
    desktop: Arc<desktop::DesktopRegistry>,
    lifecycle: Arc<lifecycle::LifecycleState>,
    system_authorities: Arc<Mutex<HashMap<String, system::SystemAuthority>>>,
}

impl LocalEngine {
    pub fn new(telemetry: Telemetry) -> Self {
        Self::with_observation_ttl(telemetry, DEFAULT_OBSERVATION_TTL)
    }

    pub fn with_observation_ttl(telemetry: Telemetry, ttl: Duration) -> Self {
        // Both the stdio server and connected native app construct this engine. Recover here
        // before either can accept input; each new owner also recovers its locked domain.
        let _ = substitutions::recover_abandoned();
        #[cfg(target_os = "macos")]
        native::initialize_policy_cache();
        #[cfg(target_os = "macos")]
        native::initialize_type_text_stage_diagnostics();
        let operator = Arc::new(operator::OperatorState::default());
        let interventions = Arc::new(intervention::InterventionMonitor::new());
        let focus_guard = focus::FocusGuard::new(native::capture_guard_space);
        let foreground_policy = Arc::new(foreground_policy::ForegroundPolicy::new());
        let desktop = Arc::new(desktop::DesktopRegistry::start(|commands, active| {
            #[cfg(target_os = "macos")]
            native::desktop_spawn(commands, operator.clone(), interventions.clone(), focus_guard.clone(), foreground_policy.clone(), active);
            #[cfg(not(target_os = "macos"))]
            drop((commands, active));
        }));
        Self {
            health: health::HealthState::new(),
            capture_artifacts: Arc::new(capture_artifact_runtime::CaptureArtifactRuntime::default()),
            structured: Arc::new(structured::Registry::default()),
            presentation: Arc::new(presentation::Presentation::default()),
            workflows: Arc::new(saved_workflow::WorkflowRegistry::default()),
            teach: Arc::new(teach_panel::TeachState::default()),
            launch_placements: Arc::new(Mutex::new(HashMap::new())),
            launch_waits: Arc::new(Mutex::new(HashMap::new())),
            desktop,
            telemetry,
            observations: Arc::new(Mutex::new(ObservationStore::new(ttl))),
            interventions,
            operator,
            focus_guard,
            foreground_policy,
            distractions: Arc::new(distractions::DistractionTracker::default()),
            recordings: Arc::new(recording::RecordingRegistry::new()),
            perception: Arc::new(Mutex::new(perception_state::PerceptionState::default())),
            capture_admission: Arc::new(capture_operator::CaptureAdmission::default()),
            lifecycle: Arc::new(lifecycle::LifecycleState::default()),
            system_authorities: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    pub fn apply_operator_command(&self, command: OperatorCommand) {
        // Intent must be visible before an authority change aborts a recording's native frame.
        // Authority still changes before cancellation and cleanup of any target work.
        self.recordings.mark_operator_stop(&command);
        if !matches!(&command, OperatorCommand::SetForegroundPolicy { .. }) {
            self.operator.apply(command.clone());
        }
        self.operator_cancel_capture_work(&command);
        crate::operator_compatibility_waits(&command);
        #[cfg(target_os = "macos")]
        if matches!(&command, OperatorCommand::Pause | OperatorCommand::StopAll) {
            native::policy_stop_consumers();
        }
        match &command {
            OperatorCommand::Pause => self.teach.close_all("operator_paused"),
            OperatorCommand::StopAll => self.teach.close_all("app_stopped_by_user"),
            _ => {}
        }
        if matches!(
            &command,
            OperatorCommand::Pause | OperatorCommand::StopAll | OperatorCommand::StopTarget { .. }
        ) {
            let mut state = self
                .perception
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            state.generation = state.generation.wrapping_add(1);
            state.retained.clear();
            state.retained_display.clear();
            state.visual.clear();
            self.capture_artifacts.revoke();
        }
        match &command {
            OperatorCommand::Pause | OperatorCommand::StopAll => self.desktop.stop_target(None),
            OperatorCommand::StopTarget { key, .. } => self.desktop.stop_target(Some(key)),
            _ => {}
        }
        match &command {
            OperatorCommand::Pause | OperatorCommand::StopAll => self.presentation.stop(None, None),
            OperatorCommand::StopTarget { key, .. } => self.presentation.stop(None, Some(key)),
            _ => {}
        }
        if let OperatorCommand::SetForegroundPolicy { mode, idle_seconds } = command {
            self.foreground_policy.set(mode, idle_seconds);
        }
        self.refresh_presentation();
    }

    /// Pause and Stop all answer first, whatever else holds input, so this reply cannot depend on
    /// lock timing. Both replies are refusals: nothing was dispatched and no authority was used.
    fn paused_outranks_busy(&self, error: EngineError) -> EngineError {
        if error.code() == "action_busy" && self.operator.overview().paused {
            EngineError::OperatorPaused
        } else {
            error
        }
    }

    pub fn desktop_has_active_ownership(&self) -> bool {
        self.desktop.has_active_ownership()
    }

    pub fn cleanup_desktop_for_shutdown(&self) -> Result<(), EngineError> {
        self.desktop.cleanup()
    }

    /// App-owned readback does not register the UI as an agent session.
    pub fn operator_overview(&self) -> OperatorStatus {
        let mut status = self.operator.overview();
        status.focus_guard = Some(self.focus_guard.overview());
        status.foreground_policy = Some(self.foreground_policy.status());
        status
    }
}
