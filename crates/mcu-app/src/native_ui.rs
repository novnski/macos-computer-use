//! The operator window uses real AppKit controls. GPUI owns the application event loop.
use futures::{
    StreamExt,
    channel::mpsc::{self, UnboundedSender},
};
use gpui::{App, BorrowAppContext, Global};
use mcu_engine::{EngineSnapshot, LocalEngine, OperatorCommand, Permissions};
use objc2::{MainThreadMarker, MainThreadOnly, rc::Retained, runtime::ProtocolObject};
use objc2_app_kit::{NSBackingStoreType, NSScrollView, NSWindow, NSWindowStyleMask};
use serde_json::{Value, json};
use std::{sync::Arc, time::Duration};
mod layout;
mod pages;
mod timeline;
pub(crate) mod widgets;
use widgets::{Form, Target, rect};

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Page {
    Status,
    General,
    Appearance,
    Blocked,
    Activity,
    Advanced,
    CapturePrivacy,
}
#[derive(Clone)]
pub enum Action {
    Page(Page),
    PickPage,
    Occlusion,
    Closed,
    Refresh,
    Status(Result<crate::status::Status, String>, Permissions),
    Setting(String, Value),
    Pause,
    Stop,
    StopTarget(String, String),
    Privacy(&'static str),
    ScreenRequest,
    Restart,
    Login(bool),
    Sites,
    BlockApp(String, String, bool),
    NeverCapture(String, bool),
    Foreground(mcu_engine::ForegroundMode),
    Retention,
    Export,
    Clear,
    Reset,
    Filter,
    Quit,
    Notice(Result<String, String>),
    TeachAnswer(String, String, String),
}
pub struct NativeUi {
    engine: LocalEngine,
    pub journal: Arc<crate::journal::Journal>,
    sender: UnboundedSender<Action>,
    worker: crate::status::StatusWorker,
    window: Option<Retained<NSWindow>>,
    delegate: Option<Retained<Target>>,
    targets: Vec<Retained<Target>>,
    table: Option<Retained<timeline::TableSource>>,
    page: Page,
    snapshot: EngineSnapshot,
    permissions: Permissions,
    stored_screen_grant: Option<bool>,
    browsers: Vec<crate::status::BrowserStatus>,
    settings: Value,
    error: Option<String>,
    checking: bool,
    failed_only: bool,
}
impl Global for NativeUi {}
pub fn install(
    cx: &mut App,
    engine: LocalEngine,
    snapshot: EngineSnapshot,
) -> UnboundedSender<Action> {
    let (sender, mut receiver) = mpsc::unbounded();
    cx.set_global(NativeUi {
        worker: crate::status::StatusWorker::new(engine.clone()),
        engine,
        journal: cx.global::<crate::presentation::SharedUi>().journal.clone(),
        sender: sender.clone(),
        window: None,
        delegate: None,
        targets: Vec::new(),
        table: None,
        page: Page::Status,
        permissions: snapshot.permissions,
        stored_screen_grant: None,
        snapshot,
        browsers: Vec::new(),
        settings: crate::preferences::read().unwrap_or_default(),
        error: None,
        checking: false,
        failed_only: false,
    });
    cx.spawn(async move |cx| {
        while let Some(action) = receiver.next().await {
            if cx
                .update(|cx| cx.update_global::<NativeUi, _>(|ui, cx| ui.perform(action, cx)))
                .is_err()
            {
                break;
            }
        }
    })
    .detach();
    sender
}
impl NativeUi {
    pub fn setup_visible(&self) -> bool {
        self.page == Page::Status && self.visible()
    }
    pub fn sender(&self) -> UnboundedSender<Action> {
        self.sender.clone()
    }
    pub fn visible(&self) -> bool {
        self.window.as_ref().is_some_and(|w| {
            w.isVisible()
                && w.occlusionState()
                    .contains(objc2_app_kit::NSWindowOcclusionState::Visible)
        })
    }
    pub fn refresh_presentation(&mut self) {
        if self.visible() && self.page == Page::Activity {
            self.rebuild();
        }
    }
    fn show(&mut self, page: Page, cx: &mut App) {
        self.page = page;
        if self.window.is_none() {
            let Some(mtm) = MainThreadMarker::new() else {
                return;
            };
            let window = unsafe {
                NSWindow::initWithContentRect_styleMask_backing_defer(
                    NSWindow::alloc(mtm),
                    rect(0., 0., 840., 660.),
                    NSWindowStyleMask::Titled
                        | NSWindowStyleMask::Closable
                        | NSWindowStyleMask::Resizable
                        | NSWindowStyleMask::Miniaturizable,
                    NSBackingStoreType::Buffered,
                    false,
                )
            };
            unsafe {
                window.setReleasedWhenClosed(false);
            }
            window.center();
            window.setContentMinSize(objc2_foundation::NSSize::new(760., 600.));
            let target = Target::new(self.sender.clone(), Action::Closed, mtm);
            window.setDelegate(Some(ProtocolObject::from_ref(&*target)));
            self.window = Some(window);
            self.delegate = Some(target);
        }
        self.settings = crate::preferences::read().unwrap_or_else(|e| {
            self.error = Some(e);
            self.settings.clone()
        });
        self.rebuild();
        if let Some(window) = &self.window {
            window.makeKeyAndOrderFront(None);
        }
        cx.activate(true);
        self.perform(Action::Refresh, cx);
        if std::env::var("MACOS_COMPUTER_USE_E2E_VM").as_deref() == Ok("1")
            && let Some(path) = std::env::var_os("MACOS_COMPUTER_USE_UI_STATE_FILE")
        {
            let _ = std::fs::write(path, format!("{page:?}"));
        }
    }
    pub fn perform(&mut self, action: Action, cx: &mut App) {
        match action {
            Action::Page(page) => {
                self.show(page, cx);
                return;
            }
            Action::PickPage => return,
            Action::Occlusion => {
                self.rebuild();
                self.engine.refresh_presentation();
                return;
            }
            Action::Closed => {
                self.window = None;
                self.delegate = None;
                self.targets.clear();
                self.table = None;
                self.engine.refresh_presentation();
                return;
            }
            Action::Refresh => {
                if self.checking || !self.visible() {
                    return;
                }
                self.checking = true;
                match crate::preferences::read() {
                    Ok(value) => {
                        self.settings = value;
                        self.publish(cx);
                    }
                    Err(e) => self.error = Some(e),
                }
                let journal = self.journal.clone();
                cx.background_executor()
                    .spawn(async move {
                        let _ = journal.reload();
                    })
                    .detach();
                match self.worker.request() {
                    Ok(receiver) => {
                        let engine = self.engine.clone();
                        let sender = self.sender.clone();
                        cx.background_executor()
                            .spawn(async move {
                                let status = receiver
                                    .recv_timeout(Duration::from_secs(5))
                                    .map_err(|_| "Status check timed out".to_owned())
                                    .and_then(|s| s);
                                let permissions = engine.operator_permissions();
                                let _ = sender.unbounded_send(Action::Status(status, permissions));
                            })
                            .detach();
                    }
                    Err(e) => {
                        self.checking = false;
                        self.error = Some(e);
                    }
                }
            }
            Action::Status(result, permissions) => {
                self.checking = false;
                self.permissions = permissions;
                match result {
                    Ok(status) => {
                        self.snapshot = status.native;
                        self.browsers = status.browsers;
                        self.stored_screen_grant = status.stored_screen_grant;
                        if let Some(granted) = self.stored_screen_grant {
                            self.engine.operator_note_screen_access_probe(granted);
                        }
                        self.error = None;
                    }
                    Err(e) => self.error = Some(e),
                }
            }
            Action::Notice(result) => {
                self.error = Some(match result {
                    Ok(text) => text,
                    Err(error) => error,
                })
            }
            Action::TeachAnswer(id, session, choice) => cx
                .update_global::<crate::teach_panels::TeachPanels, _>(|panels, _| {
                    panels.answer(&self.engine, &id, &session, &choice)
                }),
            Action::Setting(key, value) => self.save(&key, value, cx),
            Action::Pause => {
                let paused = self.engine.operator_overview().paused;
                self.engine.apply_operator_command(if paused {
                    OperatorCommand::Resume
                } else {
                    OperatorCommand::Pause
                });
            }
            Action::Stop => self.engine.apply_operator_command(OperatorCommand::StopAll),
            Action::StopTarget(key, name) => self
                .engine
                .apply_operator_command(OperatorCommand::StopTarget { key, name }),
            Action::Privacy(anchor) => cx.open_url(&format!(
                "x-apple.systempreferences:com.apple.preference.security?{anchor}"
            )),
            Action::ScreenRequest => {
                self.error = Some(
                    "A permission request is opening. Its answer is verified by a new status read."
                        .into(),
                );
                let engine = self.engine.clone();
                let sender = self.sender.clone();
                cx.background_executor()
                    .spawn(async move {
                        let result = engine.operator_request_screen_access();
                        let permissions = engine.operator_permissions();
                        let status = result.map_err(|e| e.to_string()).and_then(|_| {
                            engine
                                .snapshot(mcu_protocol::TraceContext::root())
                                .map(|native| crate::status::Status {
                                    native,
                                    browsers: Vec::new(),
                                    stored_screen_grant: crate::status::probe_screen_access().ok(),
                                })
                                .map_err(|e| e.to_string())
                        });
                        let _ = sender.unbounded_send(Action::Status(status, permissions));
                    })
                    .detach();
            }
            Action::Restart => self.restart(cx),
            Action::Login(on) => self.error = crate::login::set(on).err(),
            Action::Sites => {
                let text = self.settings["blockedSites"]
                    .as_array()
                    .map(|a| {
                        a.iter()
                            .filter_map(Value::as_str)
                            .collect::<Vec<_>>()
                            .join("\n")
                    })
                    .unwrap_or_default();
                if let Some(text) = crate::dialogs::text(
                    "Blocked websites",
                    "One pattern per line: example.com, *.example.com, example.com/path.",
                    &text,
                ) {
                    self.save(
                        "blockedSites",
                        json!(
                            text.split([',', '\n'])
                                .map(str::trim)
                                .filter(|s| !s.is_empty())
                                .collect::<Vec<_>>()
                        ),
                        cx,
                    );
                }
            }
            Action::BlockApp(key, name, blocked) => {
                let mut rows = self.settings["blockedApps"]
                    .as_array()
                    .cloned()
                    .unwrap_or_default();
                rows.retain(|r| r["key"] != key);
                if blocked {
                    rows.push(json!({"key":key,"name":name}));
                }
                self.save("blockedApps", json!(rows), cx);
            }
            Action::NeverCapture(key, on) => {
                self.error = self
                    .engine
                    .operator_set_capture_excluded(&key, on)
                    .err()
                    .map(|e| e.to_string())
            }
            Action::Foreground(mode) => {
                self.engine
                    .apply_operator_command(OperatorCommand::SetForegroundPolicy {
                        mode,
                        idle_seconds: 30,
                    })
            }
            Action::Retention => {
                if let Some(value) = crate::dialogs::text(
                    "Activity retention",
                    "Keep activity for 1 to 365 days.",
                    &self.settings["maxAgeDays"].to_string(),
                ) {
                    match value.trim().parse::<u64>() {
                        Ok(days) => self.save("maxAgeDays", json!(days), cx),
                        Err(_) => self.error = Some("Enter a whole number from 1 to 365".into()),
                    }
                }
            }
            Action::Filter => self.failed_only = !self.failed_only,
            Action::Export => self.export(cx),
            Action::Clear => self.clear(cx),
            Action::Reset => {
                if crate::dialogs::confirm(
                    "Reset all settings?",
                    "Activity history is kept. Interface, activity and foreground preferences return to their defaults.",
                ) {
                    self.error = crate::preferences::reset().err();
                    self.settings = crate::preferences::read().unwrap_or_default();
                    self.engine
                        .apply_operator_command(OperatorCommand::SetForegroundPolicy {
                            mode: mcu_engine::ForegroundMode::WhenIdle,
                            idle_seconds: 30,
                        });
                    self.publish(cx);
                }
            }
            Action::Quit => {
                if self.safe_to_exit() {
                    match self.engine.operator_prepare_capture_restart() {
                        Ok(()) => cx.quit(),
                        Err(e) => self.error = Some(e.to_string()),
                    }
                } else {
                    self.error=Some("Computer use is still active or a capture confirmation is unresolved. Stop computer use and finish the macOS prompt before quitting.".into());
                }
            }
        }
        self.rebuild();
    }
    fn save(&mut self, key: &str, value: Value, cx: &mut App) {
        match crate::preferences::update(key, value) {
            Ok(value) => {
                self.settings = value;
                self.error = None;
                self.publish(cx);
            }
            Err(e) => self.error = Some(e),
        }
    }
    fn publish(&self, cx: &mut App) {
        self.engine
            .operator_set_display_awake_allowed(self.settings["displayAwakeAllowed"] == true);
        cx.update_global::<crate::presentation::SharedUi, _>(|s, _| {
            s.settings = self.settings.clone()
        });
        self.engine.refresh_presentation();
    }
    fn safe_to_exit(&self) -> bool {
        !self.permissions.screen_capture.unresolved
            && !self
                .engine
                .operator_activity_tasks()
                .iter()
                .any(|t| t.in_flight > 0)
    }
    fn restart(&mut self, cx: &mut App) {
        if !self.safe_to_exit() {
            self.error = Some(
                "Wait for active work and the macOS capture confirmation before restarting.".into(),
            );
            return;
        }
        if let Err(e) = self.engine.operator_prepare_capture_restart() {
            self.error = Some(e.to_string());
            return;
        }
        let bundle = objc2_foundation::NSBundle::mainBundle()
            .bundlePath()
            .to_string();
        if !bundle.ends_with(".app") {
            self.engine.operator_cancel_capture_restart();
            self.error = Some("Restart is available from the installed application.".into());
            return;
        }
        match std::process::Command::new("/usr/bin/open")
            .args([
                "-g",
                "-n",
                "-a",
                &bundle,
                "--args",
                "--wait-for-engine-owner",
                &std::process::id().to_string(),
                "--show-setup",
            ])
            .spawn()
        {
            Ok(_) => cx.quit(),
            Err(e) => {
                self.engine.operator_cancel_capture_restart();
                self.error = Some(format!("Could not restart: {e}"));
            }
        }
    }
}
