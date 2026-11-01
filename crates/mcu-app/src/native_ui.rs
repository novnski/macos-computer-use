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
mod actions;
mod layout;
mod pages;
mod test_control;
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
    PickSetting(String),
    SettingsLoaded(u64, Result<Value, String>),
    Occlusion,
    Closed(u64),
    Refresh,
    Status(u64, Box<Result<crate::status::Status, String>>, Permissions),
    Setting(String, Value),
    Pause,
    Resume,
    Stop,
    StopTarget(String, String),
    Privacy(&'static str),
    ScreenRequest,
    ScreenVerify,
    Restart,
    Login(bool),
    Sites,
    ChooseApp(bool),
    AppChosen(String, String, bool, crate::dialogs::ModalPermit),
    TextEdited(crate::dialogs::Edit, String, crate::dialogs::ModalPermit),
    Confirmed(crate::dialogs::Confirmation, crate::dialogs::ModalPermit),
    ExportTo(std::path::PathBuf, crate::dialogs::ModalPermit),
    BlockApp(String, String, bool),
    NeverCapture(String, bool),
    Foreground(mcu_engine::ForegroundMode),
    Retention,
    Export,
    Clear,
    Reset,
    Filter,
    SessionFilter(Option<String>),
    AppFilter(Option<String>),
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
    status_error: Option<String>,
    status_revision: u64,
    checking: bool,
    failed_only: bool,
    activity_session: Option<String>,
    activity_app: Option<String>,
    window_generation: u64,
    table_view: Option<Retained<objc2_app_kit::NSTableView>>,
    test_mode: bool,
    settings_revision: u64,
    operator_action_revision: u64,
    operator_action_last: Option<&'static str>,
}
impl Global for NativeUi {}
pub fn install(
    cx: &mut App,
    engine: LocalEngine,
    snapshot: EngineSnapshot,
    test_mode: bool,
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
        status_error: None,
        status_revision: 0,
        checking: false,
        failed_only: false,
        activity_session: None,
        activity_app: None,
        window_generation: 0,
        table_view: None,
        test_mode,
        settings_revision: 0,
        operator_action_revision: 0,
        operator_action_last: None,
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
    fn record_operator_action(&mut self, action: &'static str) {
        if self.test_mode && std::env::var("MACOS_COMPUTER_USE_E2E_VM").as_deref() == Ok("1") {
            self.operator_action_revision = self.operator_action_revision.wrapping_add(1);
            self.operator_action_last = Some(action);
        }
    }
    pub fn operator_action_probe(&self) -> Value {
        json!({"revision":self.operator_action_revision,"last":self.operator_action_last})
    }
    pub fn settings_revision(&self) -> u64 {
        self.settings_revision
    }
    pub fn private_test_mode(&self) -> bool {
        self.test_mode
    }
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
    fn show(&mut self, page: Page, activate: bool, cx: &mut App) {
        self.page = page;
        if self.window.is_none() {
            self.window_generation = self.window_generation.wrapping_add(1);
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
            let target = Target::new(
                self.sender.clone(),
                Action::Closed(self.window_generation),
                mtm,
            );
            window.setDelegate(Some(ProtocolObject::from_ref(&*target)));
            self.window = Some(window);
            self.delegate = Some(target);
        }
        self.settings_revision = self.settings_revision.wrapping_add(1);
        self.settings = crate::preferences::read().unwrap_or_else(|e| {
            self.error = Some(e);
            self.settings.clone()
        });
        self.rebuild();
        if let Some(window) = &self.window {
            if activate {
                window.makeKeyAndOrderFront(None);
            } else {
                window.orderBack(None);
            }
        }
        if activate {
            cx.activate(true);
        }
        self.perform(Action::Refresh, cx);
        if std::env::var("MACOS_COMPUTER_USE_E2E_VM").as_deref() == Ok("1")
            && let Some(path) = std::env::var_os("MACOS_COMPUTER_USE_UI_STATE_FILE")
        {
            let _ = std::fs::write(path, format!("{page:?}"));
        }
    }
    fn save(&mut self, key: &str, value: Value, cx: &mut App) {
        self.settings_revision = self.settings_revision.wrapping_add(1);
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
        self.journal.configure(
            self.settings["enabled"].as_bool().unwrap_or(false),
            self.settings["maxAgeDays"].as_u64().unwrap_or(30),
            self.settings["maxEntries"].as_u64().unwrap_or(5000) as usize,
            self.settings["thumbnails"] == true,
        );
        self.engine
            .operator_set_display_awake_allowed(self.settings["displayAwakeAllowed"] == true);
        cx.update_global::<crate::presentation::SharedUi, _>(|s, _| {
            s.settings = self.settings.clone()
        });
        self.engine.refresh_presentation();
    }
    fn exit_block_reason(&self) -> Option<String> {
        if self
            .window
            .as_ref()
            .is_some_and(|w| w.attachedSheet().is_some())
        {
            return Some("Finish or cancel the open dialog first.".into());
        }
        match self.engine.lifecycle_status(){
            Err(error)=>Some(format!("Engine ownership could not be checked: {error}")),
            Ok(status) if status.pending_capture_confirmation=>Some("A macOS capture confirmation is unresolved. Answer it before restarting or quitting.".into()),
            Ok(status) if status.active_requests>0=>Some(format!("{} request(s) are still running. Wait for them to finish or stop computer use.",status.active_requests)),
            Ok(status) if status.active_sessions>0=>Some(format!("{} connected agent session(s) still own this engine. Close the MCP connection or end the gateway session, then restart to apply Screen Recording. Ending a turn does not disconnect it.",status.active_sessions)),
            Ok(status) if status.busy=>Some("Recording or capture cleanup is still running. Wait for it to finish.".into()),
            _=>None,
        }
    }
    fn restart(&mut self, cx: &mut App) {
        if let Some(reason) = self.exit_block_reason() {
            self.error = Some(reason);
            return;
        }
        let bundle = objc2_foundation::NSBundle::mainBundle()
            .bundlePath()
            .to_string();
        if !bundle.ends_with(".app") {
            self.error = Some("Restart is available from the installed application.".into());
            return;
        }
        if let Err(error) = self.engine.operator_prepare_capture_restart() {
            self.error = Some(error.to_string());
            return;
        }
        let mut command = std::process::Command::new("/usr/bin/open");
        command.args(["-g", "-n"]);
        for key in [
            "MACOS_COMPUTER_USE_ENGINE_SOCKET",
            "MACOS_COMPUTER_USE_ACTIVITY_DIR",
            "MACOS_COMPUTER_USE_MIGRATION_SETTINGS_DOMAIN",
            "MACOS_COMPUTER_USE_PRIVATE_ENGINE",
            "MACOS_COMPUTER_USE_PRIVATE_ENGINE_MODE",
            "MACOS_COMPUTER_USE_RUST_APP_PREVIEW",
            "MACOS_COMPUTER_USE_E2E_VM",
            "MACOS_COMPUTER_USE_E2E_TEST_GRANTS",
            "MACOS_COMPUTER_USE_E2E_SIMULATE_MISSING_GRANTS",
            "MACOS_COMPUTER_USE_E2E_REDUCE_MOTION",
            "MACOS_COMPUTER_USE_E2E_KEEP_AWAKE_IDLE_S",
            "MACOS_COMPUTER_USE_TRACE_FILE",
            "MACOS_COMPUTER_USE_LOG_STDERR",
            "MACOS_COMPUTER_USE_RUN_ID",
            "MACOS_COMPUTER_USE_SUITE",
            "MACOS_COMPUTER_USE_TASK_ID",
            "MACOS_COMPUTER_USE_EPISODE_ID",
        ] {
            if let Some(value) = std::env::var_os(key) {
                let mut pair = std::ffi::OsString::from(key);
                pair.push("=");
                pair.push(value);
                command.arg("--env").arg(pair);
            }
        }
        command.args([
            "-a",
            &bundle,
            "--args",
            "--wait-for-engine-owner",
            &std::process::id().to_string(),
            "--show-setup",
        ]);
        match command.spawn() {
            Ok(_) => cx.quit(),
            Err(error) => {
                self.engine.operator_cancel_capture_restart();
                self.error = Some(format!("Could not restart: {error}"));
            }
        }
    }
}
