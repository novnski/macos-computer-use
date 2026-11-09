//! Read-only compatibility feedback and consent. App approval stays with the MCP host.
use crate::{EngineError, EngineRequest, EngineResponse, LocalEngine, RequestControl};
use serde_json::{Value, json};
/// The last read of visible Automation prompts and when it was taken.
static AUTOMATION_PROMPTS: std::sync::Mutex<Option<(std::time::Instant, Vec<Value>)>> =
    std::sync::Mutex::new(None);
impl LocalEngine {
    /// Visible Automation prompts for the Scripts helper (docs/features/tool-loop.md, section 9),
    /// read again when the last read is 2 s old. Bounded to 1 s of Accessibility reads of
    /// protected system UI; it never runs on the app's main thread.
    pub fn automation_prompts(&self) -> Vec<Value> {
        let mut cache = AUTOMATION_PROMPTS
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some((at, prompts)) = cache.as_ref()
            && at.elapsed() < std::time::Duration::from_secs(2)
        {
            return prompts.clone();
        }
        let prompts = crate::native::visible_automation_prompts();
        *cache = Some((std::time::Instant::now(), prompts.clone()));
        prompts
    }
    /// An agent is waiting on an app (macos_wait): that is agent work, so the operator can Pause or
    /// Stop it from the menu bar even before the agent's first action.
    pub fn operator_active_waits(&self) -> bool {
        crate::active_compatibility_waits() > 0
    }
    /// The last read, without reading again (for the menu, which is built on the main thread).
    pub fn automation_prompts_cached(&self) -> Vec<Value> {
        AUTOMATION_PROMPTS
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .as_ref()
            .map(|(_, prompts)| prompts.clone())
            .unwrap_or_default()
    }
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
        value["activeSessions"] = json!(
            tasks
                .iter()
                .map(|task| task.session.as_str())
                .collect::<std::collections::HashSet<_>>()
                .len()
        );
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
        value["automationPrompts"] = json!(self.automation_prompts());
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
