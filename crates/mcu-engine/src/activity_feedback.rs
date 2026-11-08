//! Read-only compatibility feedback and consent. App approval stays with the MCP host.
use crate::{EngineError, EngineRequest, EngineResponse, LocalEngine, RequestControl};
use serde_json::{Value, json};
impl LocalEngine {
    /// Only the local application reports native presentation readback.
    pub fn operator_update_feedback(&self, value: Value) {
        *self
            .presentation
            .feedback
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = value;
    }
    /// The frame of the worker's own status item as the app last reported it (possibly null), or
    /// `None` unless AppKit reported it visible.
    pub(crate) fn own_status_item_frame(&self) -> Option<Value> {
        let feedback = self
            .presentation
            .feedback
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        (feedback["statusItemVisible"] == true).then(|| feedback["statusItemFrame"].clone())
    }
    pub fn feedback_status(&self, session: &str) -> Value {
        self.refresh_presentation();
        let mut value = self
            .presentation
            .feedback
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone();
        if !value.is_object() {
            value = json!({"statusItemVisible":false,"cursors":[],"settings":{},"presence":{"enabled":false,"visible":[]},"activity":{"enabled":false,"count":0},"reduceMotion":{"enabled":false,"source":"unavailable"}});
        }
        let operator = self.operator_overview();
        let tasks = self.operator_activity_tasks();
        value["paused"] = json!(operator.paused);
        value["stoppedAll"] = json!(operator.stopped_all);
        value["stoppedTargets"] = json!(operator.stopped_targets);
        value["activeSessions"] = json!(tasks.len());
        // This session's intervention acknowledgements; empty after turn_ended.
        value["interventionMonitors"] = json!(self.interventions.session_monitors(session));
        value["activeApps"] = json!(
            tasks
                .iter()
                .filter_map(|t| t.app_name.as_ref())
                .collect::<Vec<_>>()
        );
        value["activeApp"] = json!(
            tasks
                .iter()
                .max_by_key(|t| t.last_request_ms)
                .and_then(|t| t.app_name.as_ref())
        );
        value["targets"] = json!(tasks);
        value["realPointerWarping"] = json!(false);
        value["focusGuard"] = self.focus_guard.legacy_status();
        value["keepAwake"] = json!(self.keep_awake_status());
        value["foregroundPolicy"] = json!(operator.foreground_policy);
        let (ax_observers, ax_registrations) = crate::native::wait_observer_counts();
        value["waits"] = json!({
            "active": crate::active_compatibility_waits(),
            "sessionActive": crate::session_active_compatibility_waits(session),
            "axObservers": ax_observers,
            "axRegistrations": ax_registrations,
            "workspaceObservers": crate::native::wait_workspace_observer_count(),
            "screenStreams": 0,
            "fileSources": crate::active_wait_file_sources(),
            "totals": crate::compatibility_wait_totals(),
        });
        let own = value["cursors"]
            .as_array()
            .and_then(|rows| rows.iter().find(|r| r["session"] == session))
            .cloned();
        value["cursorVisible"] = own
            .as_ref()
            .map(|r| r["shown"].clone())
            .unwrap_or(json!(false));
        value["cursorWindowId"] = own.map(|r| r["windowId"].clone()).unwrap_or(Value::Null);
        value
    }
    pub fn consent_status(&self, session: &str, classify: &[String]) -> Result<Value, EngineError> {
        if classify.len() > 50 || classify.iter().any(|s| s.is_empty() || s.len() > 255) {
            return Err(EngineError::InvalidInput(
                "classify accepts at most 50 app identifiers, each at most 255 bytes".into(),
            ));
        }
        let feedback = self.feedback_status(session);
        let operator = self.operator_overview();
        let (choices, mut classified) = (
            self.operator_capture_privacy()?,
            self.operator_classify_apps(classify)?,
        );
        for row in &mut classified {
            row["blockedByUser"] = row["blocked"].clone();
            if !row["captureExclusionReason"].is_null() {
                row["neverCaptureReason"] = row["captureExclusionReason"].clone();
            }
            row["categorySource"] = json!("app_identity_rules");
        }
        let test_mode = crate::private_engine_configuration()?.is_some();
        Ok(
            json!({"testMode":test_mode,"approvalAuthority":"harness","harnessMode":"unknown","legacyAppRulesIgnored":true,"alwaysAllowed":[],"denied":[],"changed":[],"pending":[],"session":{"id":session,"grants":[],"denials":[]},"settings":{"enforced":false,"acceptElicitation":false,"domain":crate::interface_settings_domain()},"blocklists":feedback["settings"],"abortHotkey":feedback["abortHotkey"],"neverCapture":{"defaults":["password_manager","keychain"],"apps":choices.iter().filter(|c|c.never_capture).map(|c|&c.key).collect::<Vec<_>>(),"removedDefaults":choices.iter().filter(|c|!c.never_capture).map(|c|&c.key).collect::<Vec<_>>()},"classified":classified,"paused":operator.paused,"stoppedTargets":operator.stopped_targets,"changeableBy":"Tool approvals belong to the MCP host. Only the user changes blocklists and capture privacy in Settings; callers can only read."}),
        )
    }
    pub(crate) fn presentation_request(
        &self,
        request: EngineRequest,
        control: &RequestControl,
    ) -> Result<EngineResponse, EngineError> {
        match request {
            EngineRequest::ActivityControl { input } => self
                .activity_control(input, control)
                .map(EngineResponse::ActivityControl),
            EngineRequest::RequestPermissions => {
                self.presentation
                    .setup_requested
                    .store(true, std::sync::atomic::Ordering::Release);
                self.refresh_presentation();
                let mut value =
                    serde_json::to_value(crate::native::permissions_with_confirmation())
                        .map_err(|e| EngineError::Transport(e.to_string()))?;
                value["setupWindowRequested"] = json!(true);
                value["setupWindowShown"] =
                    self.feedback_status(control.session_id())["setupWindowShown"].clone();
                Ok(EngineResponse::RequestPermissions(value))
            }
            EngineRequest::Feedback => Ok(EngineResponse::Feedback(
                self.feedback_status(control.session_id()),
            )),
            EngineRequest::Consent { classify } => self
                .consent_status(control.session_id(), &classify)
                .map(EngineResponse::Consent),
            EngineRequest::Activity { limit } => Ok(EngineResponse::Activity(
                self.session_activity(control.session_id(), limit),
            )),
            EngineRequest::KeepAwake { display } => self
                .keep_awake_request(control.session_id(), display)
                .map(EngineResponse::KeepAwake),
            EngineRequest::BrowserActivity {
                browser_pid,
                operation,
                delivery,
            } => self
                .record_browser_activity(browser_pid, operation, delivery, control)
                .map(|()| EngineResponse::BrowserActivity),
            _ => Err(EngineError::InvalidInput(
                "Unsupported presentation request".into(),
            )),
        }
    }
}
