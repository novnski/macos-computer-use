use crate::status::{BrowserStatus, StatusWorker};
use gpui::{
    App, ClickEvent, Context, ElementId, IntoElement, Render, Window, div, prelude::*, rgb,
};
use mcu_engine::{EngineSnapshot, LocalEngine, OperatorCommand, OperatorStatus};
use std::time::{Duration, Instant};

const INK: u32 = 0x101318;
const PANEL: u32 = 0x171b21;
const LINE: u32 = 0x2b323c;
const TEXT: u32 = 0xf3f5f7;
const MUTED: u32 = 0x99a2ad;
const GREEN: u32 = 0x77c9a5;
const AMBER: u32 = 0xe2ad65;

pub struct ControlView {
    page: Page,
    settings: serde_json::Value,
    failed_only: bool,
    activity_offset: usize,
    engine: LocalEngine,
    worker: StatusWorker,
    snapshot: EngineSnapshot,
    operator: OperatorStatus,
    browsers: Vec<BrowserStatus>,
    checking: bool,
    checked: Option<Instant>,
    error: Option<String>,
    waiting_for_settings: bool,
}

impl ControlView {
    pub fn new(
        engine: LocalEngine,
        snapshot: EngineSnapshot,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Self {
        cx.observe_global::<crate::presentation::SharedUi>(|_, cx| cx.notify())
            .detach();
        cx.observe_window_activation(window, |this, window, cx| {
            if window.is_window_active() {
                this.refresh(cx);
            }
        })
        .detach();
        let mut value = Self {
            page: Page::Status,
            settings: crate::preferences::read().unwrap_or_default(),
            failed_only: false,
            activity_offset: 0,
            worker: StatusWorker::new(engine.clone()),
            operator: engine.operator_overview(),
            engine,
            snapshot,
            browsers: Vec::new(),
            checking: false,
            checked: None,
            error: None,
            waiting_for_settings: false,
        };
        value.refresh(cx);
        value
    }
    pub fn refresh(&mut self, cx: &mut Context<Self>) {
        self.reload_settings(cx);
        if self.checking {
            return;
        }
        let receiver = match self.worker.request() {
            Ok(receiver) => receiver,
            Err(error) => {
                self.error = Some(error);
                cx.notify();
                return;
            }
        };
        self.checking = true;
        self.error = None;
        cx.notify();
        let job = cx.background_executor().spawn(async move {
            receiver
                .recv_timeout(Duration::from_secs(5))
                .map_err(|_| "Status check did not finish".to_owned())
                .and_then(|result| result)
        });
        cx.spawn(async move |this, cx| {
            let result = job.await;
            let _ = this.update(cx, |this, cx| {
                this.checking = false;
                match result {
                    Ok(status) => {
                        this.snapshot = status.native;
                        this.browsers = status.browsers;
                        this.checked = Some(Instant::now());
                        this.waiting_for_settings = false;
                        this.error = None;
                    }
                    Err(error) => this.error = Some(error),
                }
                // A slow permissions/browser read must never overwrite newer operator controls.
                this.operator = this.engine.operator_overview();
                cx.notify();
            });
        })
        .detach();
    }
    pub fn sync_operator(&mut self, cx: &mut Context<Self>) {
        self.operator = self.engine.operator_overview();
        cx.notify();
    }
    pub fn stop_all(&mut self, cx: &mut Context<Self>) {
        self.engine.apply_operator_command(OperatorCommand::StopAll);
        self.operator = self.engine.operator_overview();
        cx.notify();
    }
    fn privacy(&mut self, anchor: &str, cx: &mut Context<Self>) {
        self.waiting_for_settings = true;
        cx.open_url(&format!(
            "x-apple.systempreferences:com.apple.preference.security?{anchor}"
        ));
        cx.notify();
    }
}

fn button(
    id: impl Into<ElementId>,
    label: impl Into<String>,
    action: impl Fn(&ClickEvent, &mut Window, &mut App) + 'static,
) -> impl IntoElement {
    div()
        .id(id)
        .px_4()
        .py_2()
        .rounded_md()
        .border_1()
        .border_color(rgb(LINE))
        .bg(rgb(0x222933))
        .text_color(rgb(TEXT))
        .text_sm()
        .cursor_pointer()
        .hover(|style| style.bg(rgb(0x303a47)))
        .on_click(action)
        .child(label.into())
}
fn card(title: &'static str, state: String, good: bool) -> gpui::Div {
    div()
        .flex_1()
        .p_4()
        .rounded_lg()
        .border_1()
        .border_color(rgb(LINE))
        .bg(rgb(PANEL))
        .flex()
        .flex_col()
        .gap_3()
        .child(div().text_sm().text_color(rgb(MUTED)).child(title))
        .child(
            div()
                .text_lg()
                .text_color(rgb(if good { GREEN } else { AMBER }))
                .child(state),
        )
}

impl Render for ControlView {
    fn render(&mut self, _window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        if self.page != Page::Status {
            return self.settings_page(cx);
        }
        let permissions = self.snapshot.permissions;
        let unavailable = self.error.is_some();
        let state = |allowed| {
            if unavailable {
                "Unavailable".to_owned()
            } else if allowed {
                "Allowed".to_owned()
            } else {
                "Needs access".to_owned()
            }
        };
        let mut browsers = div().flex().flex_col().gap_2();
        if self.browsers.is_empty() {
            browsers = browsers.child(div().text_sm().text_color(rgb(MUTED)).child(
                if unavailable {
                    "Browser status unavailable."
                } else if self.checking {
                    "Checking browser connections…"
                } else {
                    "No available browser connection. Load the extension, then refresh."
                },
            ));
        }
        for (index, browser) in self.browsers.iter().enumerate() {
            let name = browser.name.clone();
            let app = self
                .snapshot
                .applications
                .running
                .iter()
                .find(|app| u32::try_from(app.pid) == Ok(browser.pid));
            let key = app.and_then(|app| app.bundle_id.clone());
            let mut row =
                div()
                    .flex()
                    .items_center()
                    .justify_between()
                    .gap_3()
                    .child(div().text_sm().child(format!(
                        "{} · {}",
                        browser.name,
                        if unavailable {
                            "Status unavailable"
                        } else if browser.protocol < 4 {
                            "Extension reload needed"
                        } else if !browser.policy_ready {
                            "Reconnect extension to this preview"
                        } else {
                            "Connected"
                        }
                    )));
            if let Some(key) = key {
                row = row.child(button(
                    ("stop-browser", index as u64),
                    "Stop using",
                    cx.listener(move |this, _, _, cx| {
                        this.engine
                            .apply_operator_command(OperatorCommand::StopTarget {
                                key: key.clone(),
                                name: name.clone(),
                            });
                        this.operator = this.engine.operator_overview();
                        cx.notify();
                    }),
                ));
            }
            browsers = browsers.child(row);
        }
        let targets = self
            .operator
            .focus_guard
            .as_ref()
            .map(|guard| {
                guard
                    .targets
                    .iter()
                    .filter(|target| target.in_flight > 0)
                    .count()
            })
            .unwrap_or(0);
        let resume = self.operator.paused;
        let mut root=div().id("computer-use-control").size_full().overflow_y_scroll().flex().flex_col().gap_5().p_6().bg(rgb(INK)).text_color(rgb(TEXT))
            .child(self.tabs(cx))
            .child(div().flex().items_center().justify_between()
                .child(div().flex().flex_col().gap_1().child(div().text_2xl().font_weight(gpui::FontWeight::SEMIBOLD).child("Computer Use"))
                    .child(div().text_sm().text_color(rgb(MUTED)).child("Rust preview · permissions and control")))
                .child(div().px_3().py_1().rounded_md().bg(rgb(PANEL)).text_color(rgb(if self.operator.paused{AMBER}else{GREEN})).child(if self.operator.paused{"Paused"}else{"Enabled"})))
            .child(div().flex().gap_3()
                .child(button("pause",if resume{"Resume computer use"}else{"Pause computer use"},cx.listener(move|this,_,_,cx|{
                    this.engine.apply_operator_command(if resume{OperatorCommand::Resume}else{OperatorCommand::Pause});this.sync_operator(cx);
                })))
                .child(button("stop","Stop all computer use",cx.listener(|this,_,_,cx|this.stop_all(cx))))
                .child(button("refresh",if self.checking{"Checking…"}else{"Refresh status"},cx.listener(|this,_,_,cx|this.refresh(cx)))))
            .child(div().text_sm().text_color(rgb(MUTED)).child(format!("At last refresh: {} native targets acting · {} tracked sessions",targets,self.operator.active_sessions)))
            .child(div().flex().gap_4()
                .child(card("Accessibility",state(permissions.accessibility),permissions.accessibility&&!unavailable)
                    .child(div().text_sm().text_color(rgb(MUTED)).child("Read and operate native app controls."))
                    .child(button("accessibility","Open Accessibility Settings",cx.listener(|this,_,_,cx|this.privacy("Privacy_Accessibility",cx)))))
                .child(card("Screen Recording",state(permissions.screen_recording),permissions.screen_recording&&!unavailable)
                    .child(div().text_sm().text_color(rgb(MUTED)).child("Capture the selected app window."))
                    .child(button("screen-recording","Open Screen Recording Settings",cx.listener(|this,_,_,cx|this.privacy("Privacy_ScreenCapture",cx))))))
            .child(div().flex().flex_col().gap_3().p_4().rounded_lg().border_1().border_color(rgb(LINE)).bg(rgb(PANEL))
                .child(div().text_lg().child("Browser connections")).child(browsers))
            .child(div().text_sm().text_color(rgb(MUTED)).child("Grant access to the application you intend to use. Return here to verify the actual permission state."));
        if self.waiting_for_settings {
            root =
                root.child(div().text_sm().text_color(rgb(AMBER)).child(
                    "Settings opened. Access is not confirmed until the next status check.",
                ));
        }
        if let Some(error) = &self.error {
            root = root.child(
                div()
                    .text_sm()
                    .text_color(rgb(AMBER))
                    .child(format!("{error}. Refresh to check again.")),
            );
        }
        if self.checked.is_some() {
            root=root.child(div().text_sm().text_color(rgb(MUTED)).child("Status is checked on refresh and when this window becomes active. Opening Settings never changes a grant here."));
        }
        root
    }
}

#[path = "settings_ui.rs"]
mod settings_ui;
pub use settings_ui::Page;
