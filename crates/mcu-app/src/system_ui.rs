use mcu_engine::{ActivityEntry, LocalEngine, OperatorCommand};
use objc2::{MainThreadMarker, rc::Retained, runtime::AnyObject};
use objc2_app_kit::{
    NSApplication, NSEvent, NSEventMask, NSEventModifierFlags, NSSound, NSStatusBar, NSStatusItem,
};
use objc2_foundation::{NSCopying, NSString};
use serde_json::Value;
use std::time::{Duration, Instant};

pub struct SystemUi {
    item: Retained<NSStatusItem>,
    monitor: Option<Retained<AnyObject>>,
    last_sound: Instant,
    last_event: Option<String>,
    started: u64,
    menu_bound: bool,
}
impl SystemUi {
    pub fn new(engine: LocalEngine) -> Option<Self> {
        let mtm = MainThreadMarker::new()?;
        let item = NSStatusBar::systemStatusBar().statusItemWithLength(28.);
        if let Some(button) = item.button(mtm) {
            button.setTitle(&NSString::from_str("◈"));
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
            menu_bound: false,
        })
    }
    pub fn update(&mut self, entries: &[ActivityEntry], settings: &Value, paused: bool) {
        let Some(mtm) = MainThreadMarker::new() else {
            return;
        };
        if !self.menu_bound
            && let Some(menu) = NSApplication::sharedApplication(mtm)
                .mainMenu()
                .and_then(|m| m.itemAtIndex(0))
                .and_then(|i| i.submenu())
        {
            self.item.setMenu(Some(&menu.copy()));
            self.menu_bound = true;
        }
        self.item.setVisible(
            paused
                || settings["menuBarAlways"] == true
                || entries
                    .iter()
                    .any(|row| matches!(row.state.as_str(), "waiting" | "acting")),
        );
        if let Some(button) = self.item.button(mtm) {
            button.setTitle(&NSString::from_str(if paused { "Ⅱ" } else { "◈" }));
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
