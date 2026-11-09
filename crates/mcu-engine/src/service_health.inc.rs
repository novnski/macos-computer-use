impl LocalEngine {
    pub fn worker_health(&self) -> WorkerHealth {
        self.health.snapshot()
    }
    pub fn subscribe_main_queue_jobs(&self) -> futures::channel::mpsc::UnboundedReceiver<()> {
        self.health.subscribe_jobs()
    }
    pub fn drain_main_queue_jobs(&self) -> Vec<MainQueueJob> {
        self.health.drain_jobs()
    }
    pub fn main_queue_ready(&self) -> Result<(), EngineError> {
        self.health.main_ready()
    }
    fn diagnostic(
        &self,
        operation: Diagnostic,
        control: &RequestControl,
    ) -> Result<DiagnosticReply, EngineError> {
        if !matches!(&operation, Diagnostic::CaptureArtifacts { .. }) {
            self.health.require_diagnostic()?;
        }
        match operation {
            Diagnostic::CaptureArtifacts { command } => self.capture_artifact_diagnostic(command, control).map(DiagnosticReply::CaptureArtifacts),
            Diagnostic::Nonfinite { .. } => Ok(DiagnosticReply::Nonfinite {
                value: Some(f64::INFINITY),
                values: vec![Some(f64::NAN), Some(1.5)],
                non_finite_numbers: None,
            }),
            Diagnostic::ObjcRaise { .. } => {
                let _input = action_lock::ActionLock::acquire_controlled(control)?;
                native::diagnostic_raise()?;
                Ok(DiagnosticReply::Completed {
                    status: "completed".into(),
                    elapsed_ms: 0,
                })
            }
            Diagnostic::MainQueueStall { duration_ms } => self.health.stall(duration_ms, control),
        }
    }
}
fn health_method(request: &EngineRequest) -> &'static str {
    match request {
        EngineRequest::Diagnostic(Diagnostic::Nonfinite { .. }) => "e2e_nonfinite",
        EngineRequest::Diagnostic(Diagnostic::ObjcRaise { .. }) => "e2e_raise",
        EngineRequest::Diagnostic(Diagnostic::MainQueueStall { .. }) => "e2e_stall",
        _ => engine_operation(request)
            .strip_prefix("engine.")
            .map(|method| {
                if method == "native_batch" {
                    "batch"
                } else {
                    method
                }
            })
            .unwrap_or("request"),
    }
}
