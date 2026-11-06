use mcu_engine::{ActivityEntry, ActivityTask, LocalEngine, OperatorCommand, OperatorStatus};
use objc2::{
    MainThreadMarker,
    rc::Retained,
    runtime::{AnyObject, ProtocolObject},
};
use objc2_app_kit::{
    NSEvent, NSEventMask, NSEventModifierFlags, NSImage, NSMenu, NSStatusBar, NSStatusItem,
    NSWorkspace, NSWorkspaceAccessibilityDisplayOptionsDidChangeNotification,
    NSWorkspaceActiveSpaceDidChangeNotification,
};
use objc2_foundation::{NSNotification, NSObjectProtocol, NSString};
use serde_json::Value;
pub struct SystemUi {
    item: Retained<NSStatusItem>,
    monitor: Option<Retained<AnyObject>>,
    observers: Vec<Retained<ProtocolObject<dyn NSObjectProtocol>>>,
    menu_delegate: Retained<crate::operator_menu::MenuDelegate>,
    images: [Retained<NSImage>; 3],
    shown: u8,
    sounds: crate::sounds::Sounds,
}
impl SystemUi {
    pub fn new(
        engine: LocalEngine,
        sender: futures::channel::mpsc::UnboundedSender<crate::native_ui::Action>,
    ) -> Option<Self> {
        let mtm = MainThreadMarker::new()?;
        let item = NSStatusBar::systemStatusBar().statusItemWithLength(28.);
        item.setVisible(false);
        let menu_delegate =
            crate::operator_menu::MenuDelegate::new(engine.clone(), sender.clone(), mtm);
        item.setMenu(Some(&menu_delegate.menu()));
        if let Some(button) = item.button(mtm) {
            button.setTitle(&NSString::from_str(""));
            button.setToolTip(Some(&NSString::from_str("Computer Use")));
        }
        let stop_engine = engine.clone();
        let handler = block2::RcBlock::new(move |event: std::ptr::NonNull<NSEvent>| {
            let event = unsafe { event.as_ref() };
            let required = NSEventModifierFlags::Command
                | NSEventModifierFlags::Control
                | NSEventModifierFlags::Option;
            if event.keyCode() == 47 && event.modifierFlags().contains(required) {
                stop_engine.apply_operator_command(OperatorCommand::StopAll);
            }
        });
        let monitor =
            NSEvent::addGlobalMonitorForEventsMatchingMask_handler(NSEventMask::KeyDown, &handler);
        let mut observers = Vec::new();
        for (name, space) in [
            (
                unsafe { NSWorkspaceAccessibilityDisplayOptionsDidChangeNotification },
                false,
            ),
            (unsafe { NSWorkspaceActiveSpaceDidChangeNotification }, true),
        ] {
            let engine = engine.clone();
            let sender = sender.clone();
            let block =
                block2::RcBlock::new(move |_notification: std::ptr::NonNull<NSNotification>| {
                    if space {
                        engine.operator_hide_cursors();
                    } else {
                        engine.refresh_presentation();
                    }
                    let _ = sender.unbounded_send(crate::native_ui::Action::Occlusion);
                });
            let observer = unsafe {
                NSWorkspace::sharedWorkspace()
                    .notificationCenter()
                    .addObserverForName_object_queue_usingBlock(Some(name), None, None, &block)
            };
            observers.push(observer);
        }
        Some(Self {
            item,
            monitor,
            observers,
            menu_delegate,
            images: [
                crate::menu_art::image(false, false, mtm),
                crate::menu_art::image(true, false, mtm),
                crate::menu_art::image(false, true, mtm),
            ],
            shown: 255,
            sounds: Default::default(),
        })
    }
    pub fn update(
        &mut self,
        entries: &[ActivityEntry],
        settings: &Value,
        operator: &OperatorStatus,
        tasks: &[ActivityTask],
        capture_work: bool,
    ) {
        let Some(mtm) = MainThreadMarker::new() else {
            return;
        };
        self.menu_delegate.refresh_open();
        let visible = operator.paused
            || settings["menuBarAlways"] == true
            || !tasks.is_empty()
            || capture_work;
        if self.item.isVisible() != visible {
            self.item.setVisible(visible);
        }
        let shown = if operator.paused {
            2
        } else if !tasks.is_empty() || capture_work {
            1
        } else {
            0
        };
        if self.shown != shown
            && let Some(button) = self.item.button(mtm)
        {
            button.setImage(Some(&self.images[shown as usize]));
            button.setToolTip(Some(&NSString::from_str(if operator.paused {
                "Computer Use — Paused"
            } else if !tasks.is_empty() {
                "Computer Use — Working"
            } else {
                "Computer Use — Idle"
            })));
            self.shown = shown;
        }
        self.sounds.update(entries, tasks, settings, operator);
    }
    // Global top-left coordinates, like Accessibility frames.
    fn status_item_frame(&self) -> Value {
        let Some(mtm) = MainThreadMarker::new() else {
            return Value::Null;
        };
        let Some(window) = self.item.button(mtm).and_then(|button| button.window()) else {
            return Value::Null;
        };
        let frame = window.frame();
        let primary_height = objc2_app_kit::NSScreen::screens(mtm)
            .firstObject()
            .map(|screen| screen.frame().size.height)
            .unwrap_or(0.);
        serde_json::json!({"x":frame.origin.x,"y":primary_height-frame.origin.y-frame.size.height,"width":frame.size.width,"height":frame.size.height})
    }
    pub fn snapshot(&self) -> Value {
        serde_json::json!({"statusItemVisible":self.item.isVisible(),"statusItemFrame":self.status_item_frame(),"abortHotkey":{"registered":self.monitor.is_some(),"shortcut":"Control-Option-Command-."},"menu":MainThreadMarker::new().and_then(|mtm|self.item.menu(mtm)).map(|m|menu_json(&m)).unwrap_or_default()})
    }
    pub fn menu_open(&self) -> bool {
        self.menu_delegate.is_open()
    }
}
fn menu_json(menu: &NSMenu) -> Vec<Value> {
    menu.itemArray().iter().map(|item|{let mut row=serde_json::json!({"title":item.title().to_string(),"enabled":item.isEnabled(),"state":item.state(),"separator":item.isSeparatorItem()});if let Some(submenu)=item.submenu(){row["submenu"]=serde_json::json!(menu_json(&submenu));}row}).collect()
}
impl Drop for SystemUi {
    fn drop(&mut self) {
        NSStatusBar::systemStatusBar().removeStatusItem(&self.item);
        if let Some(monitor) = self.monitor.take() {
            unsafe {
                NSEvent::removeMonitor(&monitor);
            }
        }
        for observer in self.observers.drain(..) {
            unsafe {
                NSWorkspace::sharedWorkspace()
                    .notificationCenter()
                    .removeObserver((*observer).as_ref());
            }
        }
    }
}
