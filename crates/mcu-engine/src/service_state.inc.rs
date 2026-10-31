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
    desktop: Arc<desktop::DesktopRegistry>,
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
        let operator = Arc::new(operator::OperatorState::default());
        let interventions = Arc::new(intervention::InterventionMonitor::new());
        let focus_guard = focus::FocusGuard::new();
        let foreground_policy = Arc::new(foreground::ForegroundPolicy::new());
        let desktop = Arc::new(desktop::DesktopRegistry::new(operator.clone(), interventions.clone(), focus_guard.clone(), foreground_policy.clone()));
        Self {
            desktop,
            presentation:Arc::new(presentation::Presentation::default()),
            telemetry,
            observations: Arc::new(Mutex::new(ObservationStore::new(ttl))),
            interventions,
            operator,
            focus_guard,
            foreground_policy,
            distractions: Arc::new(distractions::DistractionTracker::default()),
            recordings: Arc::new(recording::RecordingRegistry::new()),
            system_authorities: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    pub fn apply_operator_command(&self, command: OperatorCommand) {
        match &command {
            OperatorCommand::Pause | OperatorCommand::StopAll => self.desktop.stop_target(None),
            OperatorCommand::StopTarget { key, .. } => self.desktop.stop_target(Some(key)),
            _ => {}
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

    pub fn desktop_has_active_ownership(&self) -> bool { self.desktop.has_active_ownership() }

    pub fn cleanup_desktop_for_shutdown(&self) -> Result<(), EngineError> { self.desktop.cleanup() }

    /// App-owned readback does not register the UI as an agent session.
    pub fn operator_overview(&self) -> OperatorStatus {
        let mut status=self.operator.overview();
        status.focus_guard=Some(self.focus_guard.overview());
        status.foreground_policy=Some(self.foreground_policy.status());
        status
    }
}
