//! Called only after the engine verifies the private VM App configuration.
use super::*;
impl NativeUi {
    pub fn test_control(&mut self, request: &mcu_engine::OperatorUiRequest, cx: &mut App) -> Value {
        let settings = request.operation.contains("settings");
        match request.operation.as_str() {
            "open_settings" => {
                let page = match request.page.as_deref() {
                    Some("appearance") => Page::Appearance,
                    Some("blocked") => Page::Blocked,
                    Some("activity") => Page::Activity,
                    Some("advanced") => Page::Advanced,
                    Some("capture_privacy") => Page::CapturePrivacy,
                    _ => Page::General,
                };
                self.show(page, false, cx);
            }
            "open_window" => {
                self.activity_session = None;
                self.activity_app = None;
                self.show(Page::Activity, false, cx);
            }
            "close_settings" | "close_window" => {
                if let Some(window) = &self.window {
                    window.close();
                }
                self.perform(Action::Closed(self.window_generation), cx);
            }
            "filter_window" => {
                self.activity_session = request.session.clone();
                self.activity_app = request.app.clone();
                self.rebuild();
            }
            "settings_state" => match crate::preferences::read() {
                Ok(value) => {
                    self.settings_revision = self.settings_revision.wrapping_add(1);
                    self.settings = value;
                    self.publish();
                    self.rebuild();
                }
                Err(e) => self.error = Some(e),
            },
            "window_state" => self.rebuild(),
            _ => {}
        }
        if settings {
            self.settings_state()
        } else {
            self.timeline_state()
        }
    }
    fn settings_state(&self) -> Value {
        serde_json::json!({"visible":self.window.as_ref().is_some_and(|w|w.isVisible()),"windowNumber":self.window.as_ref().map(|w|w.windowNumber()).unwrap_or(0),"isKey":self.window.as_ref().is_some_and(|w|w.isKeyWindow()),"page":format!("{:?}",self.page).to_lowercase(),"settings":self.settings,"activity":crate::activity_settings::read().ok(),"foreground":self.engine.operator_overview().foreground_policy.map(|p|format!("{:?}",p.mode).to_lowercase())})
    }
    fn timeline_state(&self) -> Value {
        let rows = self.journal.rows();
        let sessions = rows
            .iter()
            .map(|r| &r.session)
            .collect::<std::collections::HashSet<_>>()
            .len();
        let apps = rows
            .iter()
            .filter_map(|r| r.app_name.as_ref())
            .collect::<std::collections::HashSet<_>>()
            .len();
        serde_json::json!({"open":self.page==Page::Activity&&self.window.as_ref().is_some_and(|w|w.isVisible()),"windowNumber":self.window.as_ref().map(|w|w.windowNumber()).unwrap_or(0),"isKey":self.window.as_ref().is_some_and(|w|w.isKeyWindow()),"rows":self.table_view.as_ref().map(|t|t.numberOfRows()).unwrap_or(0),"sessions":sessions,"apps":apps,"sessionFilter":self.activity_session,"appFilter":self.activity_app,"message":self.error.clone().unwrap_or_default(),"overview":{"today":rows.iter().filter(|r|r.started_ms>=mcu_engine::now_ms().saturating_sub(86_400_000)).count(),"apps":apps,"sessions":sessions}})
    }
}
