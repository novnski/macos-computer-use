#[derive(Clone)]
pub struct LocalEngine {
    presentation:Arc<presentation::Presentation>,
    telemetry: Telemetry,
    observations: Arc<Mutex<ObservationStore>>,
    interventions: Arc<intervention::InterventionMonitor>,
    operator: Arc<operator::OperatorState>,
    focus_guard: Arc<focus::FocusGuard>,
    foreground_policy: Arc<foreground::ForegroundPolicy>,
    distractions: Arc<distractions::DistractionTracker>,
    recordings: Arc<recording::RecordingRegistry>,
    perception: Arc<Mutex<perception_state::PerceptionState>>,
    capture_admission: Arc<capture_operator::CaptureAdmission>,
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
        #[cfg(target_os="macos")] native::initialize_policy_cache();
        Self {
            presentation:Arc::new(presentation::Presentation::default()),
            telemetry,
            observations: Arc::new(Mutex::new(ObservationStore::new(ttl))),
            interventions: Arc::new(intervention::InterventionMonitor::new()),
            operator: Arc::new(operator::OperatorState::default()),
            focus_guard: focus::FocusGuard::new(),
            foreground_policy: Arc::new(foreground::ForegroundPolicy::new()),
            distractions: Arc::new(distractions::DistractionTracker::default()),
            recordings: Arc::new(recording::RecordingRegistry::new()),
            perception: Arc::new(Mutex::new(perception_state::PerceptionState::default())),
            capture_admission: Arc::new(capture_operator::CaptureAdmission::default()),
            system_authorities: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    pub fn apply_operator_command(&self, command: OperatorCommand) {
        self.operator_cancel_capture_work(&command);
        #[cfg(target_os="macos")] if matches!(&command,OperatorCommand::Pause|OperatorCommand::StopAll){native::policy_stop_consumers();}
        if matches!(&command, OperatorCommand::Pause | OperatorCommand::StopAll | OperatorCommand::StopTarget { .. }) {
            let mut state=self.perception.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
            state.generation=state.generation.wrapping_add(1);
            state.retained.clear();
            state.retained_display.clear();
            state.visual.clear();
        }
        match &command {OperatorCommand::Pause|OperatorCommand::StopAll=>self.presentation.stop(None,None),OperatorCommand::StopTarget{key,..}=>self.presentation.stop(None,Some(key)),_=>{}}
        match command {
            OperatorCommand::SetForegroundPolicy {
                mode,
                idle_seconds,
            } => self.foreground_policy.set(mode, idle_seconds),
            other => self.operator.apply(other),
        }
        self.refresh_presentation();
    }

    /// App-owned readback does not register the UI as an agent session.
    pub fn operator_overview(&self) -> OperatorStatus {
        let mut status=self.operator.overview();
        status.focus_guard=Some(self.focus_guard.overview());
        status.foreground_policy=Some(self.foreground_policy.status());
        status
    }
}
