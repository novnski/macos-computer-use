use crate::{AppTarget, EngineError, LocalEngine, RequestControl};
use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(
    tag = "action",
    rename_all = "snake_case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum FocusGuardOptions {
    Status,
    Allow {
        target: AppTarget,
        #[serde(default)]
        seconds: Option<f64>,
    },
    TakeEvents,
}

impl LocalEngine {
    pub(crate) fn focus_guard_request(
        &self,
        options: FocusGuardOptions,
        control: &RequestControl,
    ) -> Result<serde_json::Value, EngineError> {
        control.check_before_dispatch()?;
        self.operator.require_allowed(control.session_id(), None)?;
        match options {
            FocusGuardOptions::Status => Ok(self.focus_guard.legacy_status()),
            FocusGuardOptions::TakeEvents => Ok(
                serde_json::json!({"events":self.focus_guard.take_session_events(control.session_id())}),
            ),
            FocusGuardOptions::Allow { target, seconds } => {
                let seconds = seconds.unwrap_or(3.0);
                if !seconds.is_finite() {
                    return Err(EngineError::InvalidInput(
                        "focus guard seconds must be finite".into(),
                    ));
                }
                let seconds = seconds.clamp(0.5, 30.0);
                let app = crate::native::resolve_target(&target)?;
                self.require_operator(control, &app)?;
                control.check_before_dispatch()?;
                self.focus_guard.allow_session(
                    control.session_id(),
                    app.pid,
                    std::time::Duration::from_secs_f64(seconds),
                );
                // This only marks an intentional activation for the guard. It never activates
                // an app or grants foreground input; those routes retain their own policy.
                Ok(serde_json::json!({"allowed":app.pid,"seconds":seconds}))
            }
        }
    }
}
