use mcu_engine::{ActivityEntry, LocalEngine, OperatorCommand};
use objc2::{MainThreadMarker, rc::Retained, runtime::AnyObject};
use objc2_app_kit::{
    NSEvent, NSEventMask, NSEventModifierFlags, NSImage, NSMenu, NSSound, NSStatusBar, NSStatusItem,
};
use objc2_foundation::NSString;
use serde_json::Value;
use std::time::{Duration, Instant};

pub struct SystemUi {
    item: Retained<NSStatusItem>,
    monitor: Option<Retained<AnyObject>>,
    last_sound: Instant,
    last_event: Option<String>,
    started: u64,
    menu_delegate: Retained<crate::operator_menu::MenuDelegate>,
    images: [Retained<NSImage>; 3],
    shown: u8,
}
impl SystemUi {
    pub fn new(
        engine: LocalEngine,
        sender: futures::channel::mpsc::UnboundedSender<crate::native_ui::Action>,
    ) -> Option<Self> {
        let mtm = MainThreadMarker::new()?;
        let item = NSStatusBar::systemStatusBar().statusItemWithLength(28.);
        item.setVisible(false);
        let menu_delegate = crate::operator_menu::MenuDelegate::new(engine.clone(), sender, mtm);
        item.setMenu(Some(&menu_delegate.menu()));
        if let Some(button) = item.button(mtm) {
            button.setTitle(&NSString::from_str(""));
            button.setToolTip(Some(&NSString::from_str("Computer Use")));
        }
        let handler = block2::RcBlock::new(move |event: std::ptr::NonNull<NSEvent>| {
            let event = unsafe { event.as_ref() };
            let required = NSEventModifierFlags::Command
                | NSEventModifierFlags::Control
                | NSEventModifierFlags::Option;
            if event.keyCode() == 47 && event.modifierFlags().contains(required) {
                engine.apply_operator_command(OperatorCommand::StopAll);
            }
        });
        let monitor =
            NSEvent::addGlobalMonitorForEventsMatchingMask_handler(NSEventMask::KeyDown, &handler);
        Some(Self {
            item,
            monitor,
            last_sound: Instant::now() - Duration::from_secs(1),
            last_event: None,
            started: mcu_engine::now_ms(),
            menu_delegate,
            images: [
                crate::menu_art::image(false, false, mtm),
                crate::menu_art::image(true, false, mtm),
                crate::menu_art::image(false, true, mtm),
            ],
            shown: 255,
        })
    }
    pub fn update(
        &mut self,
        entries: &[ActivityEntry],
        settings: &Value,
        paused: bool,
        tasks: usize,
    ) {
        let Some(mtm) = MainThreadMarker::new() else {
            return;
        };
        self.menu_delegate.refresh_open();
        let visible = paused || settings["menuBarAlways"] == true || tasks > 0;
        if self.item.isVisible() != visible {
            self.item.setVisible(visible);
        }
        let shown = if paused {
            2
        } else if tasks > 0 {
            1
        } else {
            0
        };
        if self.shown != shown
            && let Some(button) = self.item.button(mtm)
        {
            button.setImage(Some(&self.images[shown as usize]));
            button.setToolTip(Some(&NSString::from_str(if paused {
                "Computer Use — Paused"
            } else if tasks > 0 {
                "Computer Use — Working"
            } else {
                "Computer Use — Idle"
            })));
            self.shown = shown;
        }
        if paused
            || settings["soundsEnabled"] != true
            || std::env::var("MACOS_COMPUTER_USE_E2E_VM").as_deref() == Ok("1")
        {
            return;
        }
        if let Some(row) = entries.iter().rev().find(|row| {
            row.started_ms >= self.started && matches!(row.state.as_str(), "finished" | "failed")
        }) {
            if self.last_event.as_ref() == Some(&row.id) {
                return;
            }
            self.last_event = Some(row.id.clone());
            let event = if row.state == "finished" {
                "finished"
            } else if row.error_code.as_deref().is_some_and(|code| {
                code == "consent_denied"
                    || code == "app_stopped_by_user"
                    || code == "operator_paused"
            }) {
                "blocked"
            } else {
                "failed"
            };
            if !settings["soundEvents"]
                .as_array()
                .is_some_and(|events| events.iter().any(|item| item == event))
            {
                return;
            }
            if self.last_sound.elapsed() < Duration::from_millis(500) {
                return;
            }
            if let Some(sound) = NSSound::soundNamed(&NSString::from_str(
                settings["soundName"].as_str().unwrap_or("Tink"),
            )) {
                let _ = sound.play();
                self.last_sound = Instant::now();
            }
        }
    }
    pub fn snapshot(&self) -> Value {
        serde_json::json!({"statusItemVisible":self.item.isVisible(),"abortHotkey":{"registered":self.monitor.is_some(),"shortcut":"Control-Option-Command-."},"menu":self.item.menu().map(|m|menu_json(&m)).unwrap_or_default()})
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
    }
}
