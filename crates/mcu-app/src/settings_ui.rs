use super::*;

#[path = "settings_ui/activity.rs"]
mod activity;
#[path = "settings_ui/general.rs"]
mod general;

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Page {
    Status,
    General,
    Appearance,
    Blocked,
    Activity,
    Advanced,
}
impl ControlView {
    pub fn show_page(&mut self, page: Page, cx: &mut Context<Self>) {
        self.page = page;
        if std::env::var("MACOS_COMPUTER_USE_E2E_VM").as_deref() == Ok("1")
            && let Some(path) = std::env::var_os("MACOS_COMPUTER_USE_UI_STATE_FILE")
        {
            let _ = std::fs::write(path, format!("{page:?}"));
        }
        self.reload_settings(cx);
        cx.notify();
    }
    pub(super) fn reload_settings(&mut self, cx: &mut Context<Self>) {
        match crate::preferences::read() {
            Ok(value) => {
                self.settings = value.clone();
                cx.update_global::<crate::presentation::SharedUi, _>(|state, _| {
                    state.settings = value
                });
                self.engine.refresh_presentation();
            }
            Err(error) => self.error = Some(error),
        }
    }
    fn save_setting(&mut self, key: &str, value: serde_json::Value, cx: &mut Context<Self>) {
        match crate::preferences::update(key, value) {
            Ok(value) => {
                self.settings = value.clone();
                self.error = None;
                cx.update_global::<crate::presentation::SharedUi, _>(|state, _| {
                    state.settings = value
                });
                self.engine.refresh_presentation();
            }
            Err(error) => self.error = Some(error),
        }
        cx.notify();
    }
    pub(super) fn tabs(&self, cx: &Context<Self>) -> gpui::Div {
        let mut row = div().flex().gap_2();
        for (id, label, page) in [
            ("status", "Control", Page::Status),
            ("general", "General", Page::General),
            ("appearance", "Appearance", Page::Appearance),
            ("blocked", "Blocked", Page::Blocked),
            ("activity", "Activity", Page::Activity),
            ("advanced", "Advanced", Page::Advanced),
        ] {
            let label = if self.page == page {
                format!("• {label}")
            } else {
                label.into()
            };
            row = row.child(button(
                id,
                label,
                cx.listener(move |this, _, _, cx| this.show_page(page, cx)),
            ));
        }
        row
    }
    fn switch(
        &self,
        key: &'static str,
        label: &'static str,
        detail: &'static str,
        cx: &Context<Self>,
    ) -> gpui::Div {
        let on = self.settings[key].as_bool().unwrap_or(false);
        div()
            .flex()
            .items_center()
            .justify_between()
            .gap_4()
            .p_3()
            .border_b_1()
            .border_color(rgb(LINE))
            .child(
                div()
                    .flex()
                    .flex_col()
                    .gap_1()
                    .child(div().text_sm().child(label))
                    .child(div().text_xs().text_color(rgb(MUTED)).child(detail)),
            )
            .child(button(
                key,
                if on { "On" } else { "Off" },
                cx.listener(move |this, _, _, cx| {
                    this.save_setting(key, serde_json::json!(!on), cx)
                }),
            ))
    }
    pub(super) fn settings_page(&mut self, cx: &mut Context<Self>) -> gpui::Stateful<gpui::Div> {
        let mut content = div().flex().flex_col().gap_4();
        match self.page {
            Page::General => {
                content = self.general_settings(cx);
            }
            Page::Appearance => {
                content=content.child(div().text_xl().child("Agent cursors"))
                    .child(div().p_6().bg(rgb(PANEL)).rounded_lg().text_lg().text_color(rgb(GREEN)).child("➤  Agent · App · acting"))
                    .child(self.switch("rustCursorEnabled","Show agent cursors","Click-through pointers are attached to the target window and disappear on Stop.",cx))
                    .child(self.switch("windowShadow","Mark the controlled window","A soft shadow is ordered below the target, never over another app.",cx))
                    .child(self.switch("cursorThinking","Waiting animation","Runs only while waiting; disabled by Reduce Motion.",cx))
                    .child(self.switch("clickRipples","Click feedback","A brief ring marks attempted presses; it does not confirm their effect.",cx));
                let scale = self.settings["cursorScale"].as_f64().unwrap_or(1.);
                content = content.child(
                    div()
                        .flex()
                        .items_center()
                        .gap_3()
                        .child(div().text_sm().child(format!("Size: {scale:.2}×")))
                        .child(button(
                            "smaller",
                            "−",
                            cx.listener(move |this, _, _, cx| {
                                this.save_setting(
                                    "cursorScale",
                                    serde_json::json!((scale - 0.25).max(0.75)),
                                    cx,
                                )
                            }),
                        ))
                        .child(button(
                            "larger",
                            "+",
                            cx.listener(move |this, _, _, cx| {
                                this.save_setting(
                                    "cursorScale",
                                    serde_json::json!((scale + 0.25).min(1.75)),
                                    cx,
                                )
                            }),
                        )),
                );
                let mut colors = div().flex().gap_2();
                for (value, label) in [("palette", "Session colours"), ("accent", "System accent")]
                {
                    colors = colors.child(button(
                        value,
                        label,
                        cx.listener(move |this, _, _, cx| {
                            this.save_setting("cursorColor", serde_json::json!(value), cx)
                        }),
                    ));
                }
                content = content.child(colors);
                let mut labels = div().flex().gap_2();
                for (value, label) in [
                    ("client", "Agent"),
                    ("client_app", "Agent and app"),
                    ("none", "No label"),
                ] {
                    labels = labels.child(button(
                        value,
                        label,
                        cx.listener(move |this, _, _, cx| {
                            this.save_setting("cursorLabel", serde_json::json!(value), cx)
                        }),
                    ));
                }
                content=content.child(labels)
                    .child(div().text_sm().text_color(rgb(MUTED)).child("Stable colours distinguish concurrent sessions. Motion stops when idle and respects Reduce Motion."));
            }
            Page::Blocked => {
                content = content
                    .child(div().text_xl().child("Blocked apps and sites"))
                    .child(self.switch(
                        "blockPasswordManagers",
                        "Password managers and Keychain",
                        "Refuse native access to this category.",
                        cx,
                    ))
                    .child(self.switch(
                        "blockFinance",
                        "Finance apps",
                        "Refuse native access to this category.",
                        cx,
                    ))
                    .child(self.switch(
                        "blockDeveloperTools",
                        "Terminals and editors",
                        "Refuse native access to this category.",
                        cx,
                    ));
                let sites = self.settings["blockedSites"]
                    .as_array()
                    .cloned()
                    .unwrap_or_default();
                let display = sites
                    .iter()
                    .filter_map(|v| v.as_str())
                    .collect::<Vec<_>>()
                    .join(", ");
                content=content.child(div().text_sm().child(if display.is_empty(){"No blocked websites".to_owned()}else{display.clone()}))
                    .child(button("edit-sites","Edit blocked websites…",cx.listener(move|this,_,_,cx|{if let Some(value)=crate::dialogs::text("Blocked websites","Separate patterns with commas or newlines. Examples: example.com, *.example.com, example.com/path.",&display){let values=value.split([',','\n']).map(str::trim).filter(|s|!s.is_empty()).collect::<Vec<_>>();this.save_setting("blockedSites",serde_json::json!(values),cx);}})));
                let blocked = self.settings["blockedApps"]
                    .as_array()
                    .cloned()
                    .unwrap_or_default();
                for (index, row) in blocked.iter().enumerate() {
                    let key = row["key"].as_str().unwrap_or("").to_owned();
                    let label = row["name"].as_str().unwrap_or(&key).to_owned();
                    content = content.child(
                        div()
                            .flex()
                            .justify_between()
                            .items_center()
                            .child(div().text_sm().child(label))
                            .child(button(
                                ("unblock", index as u64),
                                "Unblock",
                                cx.listener(move |this, _, _, cx| {
                                    let mut rows = this.settings["blockedApps"]
                                        .as_array()
                                        .cloned()
                                        .unwrap_or_default();
                                    rows.retain(|row| row["key"] != key);
                                    this.save_setting("blockedApps", serde_json::json!(rows), cx);
                                }),
                            )),
                    )
                }
                let choices = self
                    .snapshot
                    .applications
                    .running
                    .iter()
                    .filter(|app| {
                        app.bundle_id
                            .as_ref()
                            .is_some_and(|key| !blocked.iter().any(|row| row["key"] == *key))
                    })
                    .take(25)
                    .cloned()
                    .collect::<Vec<_>>();
                content = content.child(
                    div()
                        .text_sm()
                        .text_color(rgb(MUTED))
                        .child("Block a running app"),
                );
                for (index, app) in choices.into_iter().enumerate() {
                    let key = app.bundle_id.unwrap_or_default();
                    let name = app.name;
                    content = content.child(button(
                        ("block-app", index as u64),
                        name.clone(),
                        cx.listener(move |this, _, _, cx| {
                            let mut rows = this.settings["blockedApps"]
                                .as_array()
                                .cloned()
                                .unwrap_or_default();
                            rows.push(serde_json::json!({"key":key,"name":name}));
                            this.save_setting("blockedApps", serde_json::json!(rows), cx);
                        }),
                    ));
                }
            }
            Page::Activity => {
                content = self.activity_settings(cx);
            }
            Page::Advanced => {
                content=content.child(div().text_xl().child("Advanced"))
                .child(div().text_sm().child(format!("Computer Use {} · Rust preview",env!("CARGO_PKG_VERSION"))))
                .child(div().text_sm().text_color(rgb(MUTED)).child("Settings are changed only by you. Agent requests cannot save preferences or clear activity."))
                .child(button("reload-settings","Reload saved settings",cx.listener(|this,_,_,cx|this.reload_settings(cx))))
                .child(button("open-control","Permissions and control",cx.listener(|this,_,_,cx|this.show_page(Page::Status,cx))));
            }
            Page::Status => {}
        }
        let mut root = div()
            .id("computer-use-settings")
            .size_full()
            .overflow_y_scroll()
            .flex()
            .flex_col()
            .gap_5()
            .p_6()
            .bg(rgb(INK))
            .text_color(rgb(TEXT))
            .child(self.tabs(cx))
            .child(content);
        if let Some(error) = &self.error {
            root = root.child(div().text_sm().text_color(rgb(AMBER)).child(error.clone()));
        }
        root
    }
}
