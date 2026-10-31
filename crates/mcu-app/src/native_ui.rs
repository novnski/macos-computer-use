//! The operator window uses real AppKit controls. GPUI owns the application event loop.
use futures::{
    StreamExt,
    channel::mpsc::{self, UnboundedSender},
};
use gpui::{App, AppContext, Global};
use mcu_engine::{EngineSnapshot, LocalEngine, OperatorCommand, Permissions};
use objc2::{MainThreadMarker, MainThreadOnly, rc::Retained, runtime::ProtocolObject};
use objc2_app_kit::{NSBackingStoreType, NSScrollView, NSWindow, NSWindowStyleMask};
use serde_json::{Value, json};
use std::{sync::Arc, time::Duration};
mod layout;
mod actions;
mod pages;
mod timeline;
mod test_control;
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
    Closed(u64),
    Refresh,
    Status(Box<Result<crate::status::Status, String>>, Permissions),
    Setting(String, Value),
    Pause,
    Stop,
    StopTarget(String, String),
    Privacy(&'static str),
    ScreenRequest,
    ScreenVerify,
    Restart,
    Login(bool),
    Sites,
    ChooseApp(bool),
    AppChosen(String,String,bool,crate::dialogs::ModalPermit),
    TextEdited(crate::dialogs::Edit,String,crate::dialogs::ModalPermit),
    Confirmed(crate::dialogs::Confirmation,crate::dialogs::ModalPermit),
    ExportTo(std::path::PathBuf,crate::dialogs::ModalPermit),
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
    activity_session:Option<String>,activity_app:Option<String>,
    window_generation:u64,
    table_view:Option<Retained<objc2_app_kit::NSTableView>>,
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
        activity_session:None,activity_app:None,window_generation:0,table_view:None,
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
    fn show(&mut self, page: Page, activate:bool,cx: &mut App) {
        self.page = page;
        if self.window.is_none() {
            self.window_generation=self.window_generation.wrapping_add(1);
            let Some(mtm) = MainThreadMarker::new() else {
                return;
            };
            let window = NSWindow::initWithContentRect_styleMask_backing_defer(
                NSWindow::alloc(mtm),
                rect(0., 0., 840., 660.),
                NSWindowStyleMask::Titled
                    | NSWindowStyleMask::Closable
                    | NSWindowStyleMask::Resizable
                    | NSWindowStyleMask::Miniaturizable,
                NSBackingStoreType::Buffered,
                false,
            );
            unsafe {
                window.setReleasedWhenClosed(false);
            }
            window.center();
            window.setContentMinSize(objc2_foundation::NSSize::new(760., 600.));
            let target = Target::new(self.sender.clone(), Action::Closed(self.window_generation), mtm);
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
            if activate{window.makeKeyAndOrderFront(None);}else{window.orderBack(None);}
        }
        if activate{cx.activate(true);}
        self.perform(Action::Refresh, cx);
        if std::env::var("MACOS_COMPUTER_USE_E2E_VM").as_deref() == Ok("1")
            && let Some(path) = std::env::var_os("MACOS_COMPUTER_USE_UI_STATE_FILE")
        {
            let _ = std::fs::write(path, format!("{page:?}"));
        }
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
