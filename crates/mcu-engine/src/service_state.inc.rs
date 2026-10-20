#[derive(Clone)]
pub struct LocalEngine {
    telemetry: Telemetry,
    observations: Arc<Mutex<ObservationStore>>,
    interventions: Arc<intervention::InterventionMonitor>,
    operator: Arc<operator::OperatorState>,
    focus_guard: Arc<focus::FocusGuard>,
    foreground_policy: Arc<foreground::ForegroundPolicy>,
    distractions: Arc<distractions::DistractionTracker>,
}

impl LocalEngine {
    pub fn new(telemetry: Telemetry) -> Self {
        Self::with_observation_ttl(telemetry, DEFAULT_OBSERVATION_TTL)
    }

    pub fn with_observation_ttl(telemetry: Telemetry, ttl: Duration) -> Self {
        Self {
            telemetry,
            observations: Arc::new(Mutex::new(ObservationStore::new(ttl))),
            interventions: Arc::new(intervention::InterventionMonitor::new()),
            operator: Arc::new(operator::OperatorState::default()),
            focus_guard: focus::FocusGuard::new(),
            foreground_policy: Arc::new(foreground::ForegroundPolicy::new()),
            distractions: Arc::new(distractions::DistractionTracker::default()),
        }
    }

    pub fn apply_operator_command(&self, command: OperatorCommand) {
        match command {
            OperatorCommand::SetForegroundPolicy {
                mode,
                idle_seconds,
            } => self.foreground_policy.set(mode, idle_seconds),
            other => self.operator.apply(other),
        }
    }
}
