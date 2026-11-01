//! Rows are built on menu open; native NSMenuItems provide keyboard and VoiceOver actions.
use crate::native_ui::{Action, Page, widgets::Target};
use futures::channel::mpsc::UnboundedSender;
use mcu_engine::LocalEngine;
use objc2::{
    DefinedClass, MainThreadMarker, MainThreadOnly, define_class, msg_send, rc::Retained,
    runtime::ProtocolObject, sel,
};
use objc2_app_kit::{NSMenu, NSMenuDelegate, NSMenuItem};
use objc2_foundation::{NSObject, NSObjectProtocol, NSString};
use std::{
    cell::{Cell, RefCell},
    time::{Duration, Instant},
};
pub struct MenuState {
    engine: LocalEngine,
    sender: UnboundedSender<Action>,
    targets: RefCell<Vec<Retained<Target>>>,
    open: Cell<bool>,
    updated: Cell<Instant>,
    menu: RefCell<Option<Retained<NSMenu>>>,
}
define_class!(
    #[unsafe(super(NSObject))]
    #[thread_kind = MainThreadOnly]
    #[ivars = MenuState]
    pub struct MenuDelegate;
    unsafe impl NSObjectProtocol for MenuDelegate {}
    unsafe impl NSMenuDelegate for MenuDelegate {
        #[unsafe(method(menuNeedsUpdate:))]
        fn needs_update(&self, menu: &NSMenu) {
            self.rebuild(menu);
        }
        #[unsafe(method(menuDidClose:))]
        fn closed(&self, _menu: &NSMenu) {
            self.ivars().open.set(false);
        }
        #[unsafe(method(menuWillOpen:))]
        fn opened(&self, _menu: &NSMenu) {
            self.ivars().open.set(true);
        }
    }
);
impl MenuDelegate {
    pub fn new(
        engine: LocalEngine,
        sender: UnboundedSender<Action>,
        mtm: MainThreadMarker,
    ) -> Retained<Self> {
        let this = Self::alloc(mtm).set_ivars(MenuState {
            engine,
            sender,
            targets: RefCell::new(Vec::new()),
            open: Cell::new(false),
            updated: Cell::new(Instant::now()),
            menu: RefCell::new(None),
        });
        unsafe { msg_send![super(this), init] }
    }
    pub fn menu(&self) -> Retained<NSMenu> {
        let menu = NSMenu::new(MainThreadMarker::new().expect("main thread"));
        menu.setDelegate(Some(ProtocolObject::from_ref(self)));
        self.rebuild(&menu);
        *self.ivars().menu.borrow_mut() = Some(menu.clone());
        menu
    }
    pub fn is_open(&self) -> bool {
        self.ivars().open.get()
    }
    pub fn refresh_open(&self) {
        if self.is_open() && self.ivars().updated.get().elapsed() >= Duration::from_secs(1) {
            self.ivars().updated.set(Instant::now());
            if let Some(menu) = self.ivars().menu.borrow().as_ref() {
                self.rebuild(menu);
            }
        }
    }
    fn item(&self, menu: &NSMenu, title: &str, key: &str, action: Action) {
        let mtm = MainThreadMarker::new().expect("main thread");
        let target = Target::new(self.ivars().sender.clone(), action, mtm);
        let item = unsafe {
            NSMenuItem::initWithTitle_action_keyEquivalent(
                NSMenuItem::alloc(mtm),
                &NSString::from_str(title),
                Some(sel!(invoke:)),
                &NSString::from_str(key),
            )
        };
        unsafe {
            item.setTarget(Some(&target));
        }
        menu.addItem(&item);
        self.ivars().targets.borrow_mut().push(target);
    }
    fn rebuild(&self, menu: &NSMenu) {
        menu.removeAllItems();
        self.ivars().targets.borrow_mut().clear();
        let status = self.ivars().engine.operator_overview();
        let mtm = MainThreadMarker::new().expect("main thread");
        let header = unsafe {
            NSMenuItem::initWithTitle_action_keyEquivalent(
                NSMenuItem::alloc(mtm),
                &NSString::from_str(if status.paused {
                    "Computer Use · Paused"
                } else if status.stopped_all {
                    "Stopped by you"
                } else {
                    "Computer Use"
                }),
                None,
                &NSString::from_str(""),
            )
        };
        header.setEnabled(false);
        menu.addItem(&header);
        self.item(
            menu,
            if status.paused {
                "Resume computer use"
            } else {
                "Pause computer use"
            },
            "",
            if status.paused {
                Action::Resume
            } else {
                Action::Pause
            },
        );
        self.item(menu, "Stop all computer use", ".", Action::Stop);
        let mut tasks = self.ivars().engine.operator_activity_tasks();
        tasks.sort_by_key(|t| t.started_ms);
        let now = mcu_engine::now_ms();
        for task in tasks {
            if let Some(key) = task.target_key {
                let name = task.app_name.unwrap_or_else(|| "App".into());
                let submenu = NSMenu::new(mtm);
                self.item(
                    &submenu,
                    &format!("Stop using {name}"),
                    "",
                    Action::StopTarget(key, name.clone()),
                );
                let item = unsafe {
                    NSMenuItem::initWithTitle_action_keyEquivalent(
                        NSMenuItem::alloc(mtm),
                        &NSString::from_str(&format!(
                            "{name} · {}s",
                            now.saturating_sub(task.started_ms) / 1000
                        )),
                        None,
                        &NSString::from_str(""),
                    )
                };
                item.setSubmenu(Some(&submenu));
                menu.addItem(&item);
            }
        }
        menu.addItem(&NSMenuItem::separatorItem(mtm));
        for (title, page) in [
            ("Permissions and control…", Page::Status),
            ("Settings…", Page::General),
            ("Activity Timeline…", Page::Activity),
            ("Capture Privacy…", Page::CapturePrivacy),
        ] {
            self.item(
                menu,
                title,
                if page == Page::General { "," } else { "" },
                Action::Page(page),
            );
        }
        menu.addItem(&NSMenuItem::separatorItem(mtm));
        self.item(menu, "Quit Computer Use", "q", Action::Quit);
    }
}
