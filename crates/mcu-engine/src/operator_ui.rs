//! A bounded bridge for the existing VM-only native window E2Es. No setting/history mutations.
use crate::{EngineError, LocalEngine, PrivateEngineMode, RequestControl};
use serde_json::Value;
use std::{
    sync::{Condvar, Mutex},
    time::{Duration, Instant},
};
#[derive(Clone, Debug)]
pub struct OperatorUiRequest {
    pub id: String,
    pub operation: String,
    pub page: Option<String>,
    pub session: Option<String>,
    pub app: Option<String>,
}
struct Pending {
    request: OperatorUiRequest,
    claimed: bool,
    result: Option<Value>,
    expires: Instant,
}
#[derive(Default)]
pub(crate) struct OperatorUiState {
    pending: Mutex<Vec<Pending>>,
    wake: Condvar,
}
impl LocalEngine {
    pub fn operator_pending_ui_requests(&self) -> Vec<OperatorUiRequest> {
        let mut pending = self
            .presentation
            .ui
            .pending
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let now = Instant::now();
        pending.retain(|p| p.expires > now);
        pending
            .iter_mut()
            .filter_map(|p| {
                if p.claimed || p.result.is_some() {
                    None
                } else {
                    p.claimed = true;
                    Some(p.request.clone())
                }
            })
            .collect()
    }
    pub fn operator_answer_ui_request(&self, id: &str, result: Value) -> bool {
        let mut pending = self
            .presentation
            .ui
            .pending
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let Some(item) = pending
            .iter_mut()
            .find(|p| p.request.id == id && p.expires > Instant::now())
        else {
            return false;
        };
        item.result = Some(result);
        self.presentation.ui.wake.notify_all();
        true
    }
    pub(crate) fn activity_control(
        &self,
        input: Value,
        control: &RequestControl,
    ) -> Result<Value, EngineError> {
        let operation = input["operation"].as_str().unwrap_or("status");
        if operation == "status" {
            return Ok(self.feedback_status(control.session_id())["activity"].clone());
        }
        if ![
            "open_settings",
            "settings_state",
            "close_settings",
            "open_window",
            "window_state",
            "filter_window",
            "close_window",
        ]
        .contains(&operation)
        {
            return Err(EngineError::InvalidInput("Activity operations are list and status; history changes require the native user controls".into()));
        }
        if !crate::private_engine_configuration()?
            .is_some_and(|c| matches!(c.mode, PrivateEngineMode::App))
        {
            return Err(EngineError::InvalidInput(
                "Native UI test controls require the verified private VM app".into(),
            ));
        }
        let field = |key: &str, limit| -> Result<Option<String>, EngineError> {
            match input.get(key) {
                None | Some(Value::Null) => Ok(None),
                Some(Value::String(s)) if s.len() <= limit && !s.chars().any(char::is_control) => {
                    Ok(Some(s.clone()))
                }
                _ => Err(EngineError::InvalidInput(format!(
                    "Invalid UI filter: {key}"
                ))),
            }
        };
        let request = OperatorUiRequest {
            id: uuid::Uuid::new_v4().to_string(),
            operation: operation.into(),
            page: field("page", 32)?,
            session: field("session", 160)?,
            app: field("app", 255)?,
        };
        let timeout = control
            .remaining()
            .unwrap_or(Duration::from_secs(2))
            .min(Duration::from_secs(2));
        let expires = Instant::now() + timeout;
        let mut pending = self
            .presentation
            .ui
            .pending
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        pending.retain(|p| p.expires > Instant::now());
        if pending.len() >= 16 {
            return Err(EngineError::ActionBusy);
        }
        pending.push(Pending {
            request: request.clone(),
            claimed: false,
            result: None,
            expires,
        });
        drop(pending);
        self.refresh_presentation();
        let mut pending = self
            .presentation
            .ui
            .pending
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        loop {
            let result = pending
                .iter_mut()
                .find(|p| p.request.id == request.id)
                .and_then(|p| p.result.take());
            if let Some(result) = result {
                pending.retain(|p| p.request.id != request.id);
                return Ok(result);
            }
            if let Err(error) = control.check_before_dispatch() {
                pending.retain(|p| p.request.id != request.id);
                return Err(error);
            }
            if Instant::now() >= expires {
                pending.retain(|p| p.request.id != request.id);
                return Err(EngineError::InvalidInput(
                    "Native operator UI did not answer before its deadline".into(),
                ));
            }
            (pending, _) = self
                .presentation
                .ui
                .wake
                .wait_timeout(pending, Duration::from_millis(25))
                .unwrap_or_else(std::sync::PoisonError::into_inner);
        }
    }
}
