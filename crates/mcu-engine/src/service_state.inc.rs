#[derive(Clone)]
pub struct LocalEngine {
    presentation: Arc<presentation::Presentation>,
    workflows: Arc<saved_workflow::WorkflowRegistry>,
    teach: Arc<teach::TeachState>,
    telemetry: Telemetry,
    observations: Arc<Mutex<ObservationStore>>,
    interventions: Arc<intervention::InterventionMonitor>,
    operator: Arc<operator::OperatorState>,
    focus_guard: Arc<focus::FocusGuard>,
    foreground_policy: Arc<foreground::ForegroundPolicy>,
    distractions: Arc<distractions::DistractionTracker>,
    recordings: Arc<recording::RecordingRegistry>,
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
        Self {
            presentation: Arc::new(presentation::Presentation::default()),
            workflows: Arc::new(saved_workflow::WorkflowRegistry::default()),
            teach: Arc::new(teach::TeachState::default()),
            telemetry,
            observations: Arc::new(Mutex::new(ObservationStore::new(ttl))),
            interventions: Arc::new(intervention::InterventionMonitor::new()),
            operator: Arc::new(operator::OperatorState::default()),
            focus_guard: focus::FocusGuard::new(),
            foreground_policy: Arc::new(foreground::ForegroundPolicy::new()),
            distractions: Arc::new(distractions::DistractionTracker::default()),
            recordings: Arc::new(recording::RecordingRegistry::new()),
            system_authorities: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    pub fn apply_operator_command(&self, command: OperatorCommand) {
        match &command {
            OperatorCommand::Pause => self.teach.close_all("operator_paused"),
            OperatorCommand::StopAll => self.teach.close_all("app_stopped_by_user"),
            _ => {}
        }
        match &command {
            OperatorCommand::Pause | OperatorCommand::StopAll => self.presentation.stop(None, None),
            OperatorCommand::StopTarget { key, .. } => self.presentation.stop(None, Some(key)),
            _ => {}
        }
        match command {
            OperatorCommand::SetForegroundPolicy { mode, idle_seconds } => {
                self.foreground_policy.set(mode, idle_seconds)
            }
            other => self.operator.apply(other),
        }
        self.refresh_presentation();
    }

    /// App-owned readback does not register the UI as an agent session.
    pub fn operator_overview(&self) -> OperatorStatus {
        let mut status = self.operator.overview();
        status.focus_guard = Some(self.focus_guard.overview());
        status.foreground_policy = Some(self.foreground_policy.status());
        status
    }
}
