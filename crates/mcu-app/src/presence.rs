//! Optional, nonactivating notices. No panel, timer or task bookkeeping while disabled.
use mcu_engine::{ActivityEntry, ActivityTask, OperatorStatus};
use objc2::{MainThreadMarker, MainThreadOnly, rc::Retained};
use objc2_app_kit::{
    NSBackingStoreType, NSColor, NSFont, NSPanel, NSScreen, NSTextField, NSView,
    NSWindowSharingType, NSWindowStyleMask,
};
use objc2_foundation::{NSPoint, NSRect, NSSize, NSString};
use serde_json::Value;
use std::{
    collections::{HashMap, HashSet},
    time::{Duration, Instant},
};
struct Notice {
    panel: Retained<NSPanel>,
    expires: Instant,
    text: String,
}
impl Drop for Notice {
    fn drop(&mut self) {
        self.panel.close();
    }
}
#[derive(Default)]
pub struct Presence {
    panels: Vec<Notice>,
    announced: HashSet<(String, u64, i32)>,
    tasks: HashMap<String, ActivityTask>,
}
impl Presence {
    pub fn snapshot(&self, enabled: bool) -> Value {
        serde_json::json!({"enabled":enabled,"visible":self.panels.iter().filter(|p|p.panel.isVisible()).map(|p|serde_json::json!({"text":p.text,"windowId":p.panel.windowNumber()})).collect::<Vec<_>>()})
    }
    pub fn update(
        &mut self,
        tasks: &[ActivityTask],
        entries: &[ActivityEntry],
        settings: &Value,
        operator: &OperatorStatus,
    ) -> bool {
        if settings["notices"] != true
            || std::env::var("MACOS_COMPUTER_USE_ACTIVITY").as_deref() == Ok("off")
        {
            self.panels.clear();
            self.announced.clear();
            self.tasks.clear();
            return false;
        }
        let now = Instant::now();
        self.panels.retain(|p| p.expires > now);
        if operator.paused || operator.stopped_all {
            self.panels.clear();
            self.announced.clear();
            self.tasks.clear();
            return false;
        }
        let current: HashMap<_, _> = tasks
            .iter()
            .map(|t| (t.session.clone(), t.clone()))
            .collect();
        let ended: Vec<_> = self
            .tasks
            .values()
            .filter(|old| !current.contains_key(&old.session))
            .cloned()
            .collect();
        for old in ended {
            let suppressed = operator
                .stopped_targets
                .iter()
                .any(|t| old.target_key.as_deref() == Some(&t.key));
            if !suppressed
                && self
                    .announced
                    .iter()
                    .any(|(session, start, _)| *session == old.session && *start == old.started_ms)
            {
                self.show(
                    &format!(
                        "Computer use finished in {}",
                        old.app_name.as_deref().unwrap_or("the app")
                    ),
                    old.app_pid,
                    entries,
                    settings,
                );
            }
        }
        for task in tasks {
            let Some(pid) = task.app_pid else {
                continue;
            };
            let key = (task.session.clone(), task.started_ms, pid);
            if self.announced.insert(key) {
                self.show(
                    &format!(
                        "{} is using {}. Stop from the menu bar.",
                        task.client,
                        task.app_name.as_deref().unwrap_or("an app")
                    ),
                    Some(pid),
                    entries,
                    settings,
                );
            }
        }
        self.announced.retain(|(session, start, _)| {
            current.get(session).is_some_and(|t| t.started_ms == *start)
        });
        self.tasks = current;
        !self.panels.is_empty()
    }
    fn show(&mut self, text: &str, pid: Option<i32>, entries: &[ActivityEntry], settings: &Value) {
        let Some(mtm) = MainThreadMarker::new() else {
            return;
        };
        if self.panels.len() >= 3 {
            self.panels.remove(0);
        }
        let screens = NSScreen::screens(mtm);
        let primary = screens
            .firstObject()
            .map(|s| s.frame().size.height)
            .unwrap_or(0.);
        let target = entries
            .iter()
            .rev()
            .find(|r| r.app_pid == pid)
            .and_then(|r| r.window_bounds);
        let screen = screens
            .iter()
            .find(|s| {
                target.is_some_and(|r| {
                    let p = NSPoint::new(r.x + r.width / 2., primary - r.y - r.height / 2.);
                    let b = s.frame();
                    p.x >= b.origin.x
                        && p.x < b.origin.x + b.size.width
                        && p.y >= b.origin.y
                        && p.y < b.origin.y + b.size.height
                })
            })
            .or_else(|| screens.firstObject())
            .map(|s| s.visibleFrame());
        let Some(screen) = screen else {
            return;
        };
        let position = settings["noticePosition"].as_str().unwrap_or("top-center");
        let x = if position.ends_with("right") {
            screen.origin.x + screen.size.width - 438.
        } else {
            screen.origin.x + (screen.size.width - 420.) / 2.
        };
        let stack = self.panels.len() as f64 * 76.;
        let y = if position.starts_with("bottom") {
            screen.origin.y + 18. + stack
        } else {
            screen.origin.y + screen.size.height - 86. - stack
        };
        let panel = NSPanel::initWithContentRect_styleMask_backing_defer(
            NSPanel::alloc(mtm),
            NSRect::new(NSPoint::new(x, y), NSSize::new(420., 64.)),
            NSWindowStyleMask::Borderless | NSWindowStyleMask::NonactivatingPanel,
            NSBackingStoreType::Buffered,
            false,
        );
        unsafe {
            panel.setReleasedWhenClosed(false);
        }
        panel.setHidesOnDeactivate(false);
        panel.setIgnoresMouseEvents(true);
        panel.setSharingType(NSWindowSharingType::None);
        panel.setLevel(25);
        panel.setBackgroundColor(Some(&NSColor::windowBackgroundColor()));
        panel.setHasShadow(true);
        let view = NSView::initWithFrame(
            NSView::alloc(mtm),
            NSRect::new(NSPoint::new(0., 0.), NSSize::new(420., 64.)),
        );
        let label = NSTextField::wrappingLabelWithString(&NSString::from_str(text), mtm);
        label.setFrame(NSRect::new(NSPoint::new(16., 12.), NSSize::new(388., 42.)));
        label.setFont(Some(&NSFont::systemFontOfSize(13.)));
        view.addSubview(&label);
        panel.setContentView(Some(&view));
        panel.orderFrontRegardless();
        // AppKit announces the same visible text, without using Notification Center.
        announce(&panel, text);
        self.panels.push(Notice {
            panel,
            expires: Instant::now() + Duration::from_secs(4),
            text: text.into(),
        });
    }
}
fn announce(panel: &NSPanel, text: &str) {
    use objc2_app_kit::{
        NSAccessibilityAnnouncementKey, NSAccessibilityAnnouncementRequestedNotification,
        NSAccessibilityPostNotificationWithUserInfo, NSAccessibilityPriorityKey,
    };
    use objc2_foundation::{NSDictionary, NSNumber};
    let message = NSString::from_str(text);
    let priority = NSNumber::new_i32(10);
    let info = NSDictionary::from_slices(
        &[unsafe { NSAccessibilityAnnouncementKey }, unsafe {
            NSAccessibilityPriorityKey
        }],
        &[&*message as &objc2::runtime::AnyObject, &*priority],
    );
    unsafe {
        NSAccessibilityPostNotificationWithUserInfo(
            panel,
            NSAccessibilityAnnouncementRequestedNotification,
            Some(&info),
        );
    }
}
