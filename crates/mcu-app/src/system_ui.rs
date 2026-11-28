use mcu_engine::{ActivityEntry, ActivityTask, LocalEngine, OperatorStatus};
use objc2::{MainThreadMarker, rc::Retained, runtime::ProtocolObject};
use objc2_app_kit::{
    NSImage, NSStatusBar, NSStatusItem, NSWorkspace,
    NSWorkspaceAccessibilityDisplayOptionsDidChangeNotification,
    NSWorkspaceActiveSpaceDidChangeNotification,
};
use objc2_foundation::{NSNotification, NSObjectProtocol, NSString};
use serde_json::Value;
pub struct SystemUi {
    item: Retained<NSStatusItem>,
    abort_hotkey: i32,
    observers: Vec<Retained<ProtocolObject<dyn NSObjectProtocol>>>,
    menu_delegate: Retained<crate::operator_menu::MenuDelegate>,
    images: [Retained<NSImage>; 3],
    shown: u8,
    sounds: crate::sounds::Sounds,
    menu_rows: Vec<crate::operator_menu::Row>,
}
impl SystemUi {
    pub fn new(
        engine: LocalEngine,
        sender: futures::channel::mpsc::UnboundedSender<crate::operator_controls::Action>,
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
        let abort_hotkey = crate::abort_hotkey::register(engine.clone());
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
                    let _ = sender.unbounded_send(crate::operator_controls::Action::Occlusion);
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
            abort_hotkey,
            observers,
            menu_delegate,
            images: [
                crate::menu_art::image(false, false, mtm),
                crate::menu_art::image(true, false, mtm),
                crate::menu_art::image(false, true, mtm),
            ],
            shown: 255,
            sounds: Default::default(),
            menu_rows: Vec::new(),
        })
    }
    pub fn update(
        &mut self,
        entries: &[ActivityEntry],
        settings: &Value,
        operator: &OperatorStatus,
        tasks: &[ActivityTask],
        prompts: &[Value],
        capture_work: bool,
    ) {
        let Some(mtm) = MainThreadMarker::new() else {
            return;
        };
        self.menu_delegate.refresh_open();
        self.menu_rows = crate::operator_menu::rows(operator, tasks, prompts, mcu_engine::now_ms());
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
    /// Whether the menu-bar item can actually be seen (docs/features/permissions.md, item 40). On
    /// a display with a camera housing, status items that do not fit to its right are hidden with
    /// no API signal, and on macOS 26+ the user can turn an app's item off. Both are inferred from
    /// geometry and window occlusion; nothing here changes the menu bar.
    fn status_item_placement(&self) -> Value {
        let requested = self.item.isVisible();
        let window = MainThreadMarker::new()
            .filter(|_| requested)
            .and_then(|mtm| self.item.button(mtm))
            .and_then(|button| button.window());
        let (Some(mtm), Some(window)) = (MainThreadMarker::new(), window) else {
            return serde_json::json!({"requestedVisible":requested,"windowOnScreen":false,"likelyHidden":requested});
        };
        let frame = window.frame();
        let screens = objc2_app_kit::NSScreen::screens(mtm);
        let overlaps = |area: objc2_foundation::NSRect| {
            frame.origin.x < area.origin.x + area.size.width
                && area.origin.x < frame.origin.x + frame.size.width
                && frame.origin.y < area.origin.y + area.size.height
                && area.origin.y < frame.origin.y + frame.size.height
        };
        let home = window
            .screen()
            .or_else(|| screens.iter().find(|screen| overlaps(screen.frame())));
        let occlusion_visible = window
            .occlusionState()
            .contains(objc2_app_kit::NSWindowOcclusionState::Visible);
        // Status items keep the same distance from the right edge on every display's menu bar.
        let right_edge = home
            .as_ref()
            .map_or(frame.origin.x + frame.size.width, |screen| {
                let bounds = screen.frame();
                bounds.origin.x + bounds.size.width
            });
        let from_right = right_edge - frame.origin.x;
        let empty =
            |area: objc2_foundation::NSRect| area.size.width <= 0. || area.size.height <= 0.;
        let notched = screens
            .iter()
            .filter(|screen| {
                !empty(screen.auxiliaryTopLeftArea()) && !empty(screen.auxiliaryTopRightArea())
            })
            .map(|screen| {
                let bounds = screen.frame();
                let right = screen.auxiliaryTopRightArea();
                let left = bounds.origin.x + bounds.size.width - from_right;
                serde_json::json!({"display":screen.localizedName().to_string(),"hiddenBehindCameraHousing":left<right.origin.x,"spaceRightOfHousing":right.size.width,"itemDistanceFromRight":from_right})
            })
            .collect::<Vec<_>>();
        let hidden_on_notch = notched
            .iter()
            .any(|row| row["hiddenBehindCameraHousing"] == true);
        serde_json::json!({
            "requestedVisible":true,
            "windowOnScreen":window.isVisible() && home.is_some(),
            "occlusionVisible":occlusion_visible,
            "frame":{"x":frame.origin.x,"y":frame.origin.y,"width":frame.size.width,"height":frame.size.height},
            "notchedDisplays":notched,
            "likelyHidden":!window.isVisible() || home.is_none() || !occlusion_visible || hidden_on_notch,
        })
    }
    pub fn snapshot(&self) -> Value {
        serde_json::json!({"statusItemVisible":self.item.isVisible(),"statusItemFrame":self.status_item_frame(),"statusItem":self.status_item_placement(),"abortHotkey":{"registered":self.abort_hotkey==0,"status":self.abort_hotkey,"shortcut":"Control-Option-Command-."},"menu":crate::operator_menu::rows_json(&self.menu_rows),"soundProbe":self.sounds.probe()})
    }
    pub fn menu_open(&self) -> bool {
        self.menu_delegate.is_open()
    }
}
impl Drop for SystemUi {
    fn drop(&mut self) {
        NSStatusBar::systemStatusBar().removeStatusItem(&self.item);
        for observer in self.observers.drain(..) {
            unsafe {
                NSWorkspace::sharedWorkspace()
                    .notificationCenter()
                    .removeObserver((*observer).as_ref());
            }
        }
    }
}
