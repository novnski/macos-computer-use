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
    kind: &'static str,
    session: String,
    client: String,
}
impl Notice {
    fn snapshot(&self, visible: bool) -> Value {
        serde_json::json!({
            "kind":self.kind,"session":self.session,"client":self.client,
            "text":self.text,"windowId":self.panel.windowNumber(),"visible":visible,
            "nonActivating":self.panel.styleMask().contains(NSWindowStyleMask::NonactivatingPanel)
                && !self.panel.isKeyWindow() && !self.panel.isMainWindow(),
            "ignoresMouse":self.panel.ignoresMouseEvents()
        })
    }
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
    recent: Vec<Value>,
}
impl Presence {
    pub fn snapshot(&self, enabled: bool) -> Value {
        let announced = self.announced.iter().fold(
            HashMap::<&str, Vec<i32>>::new(),
            |mut rows, (session, _, pid)| {
                rows.entry(session).or_default().push(*pid);
                rows
            },
        );
        serde_json::json!({"enabled":enabled,"stopHint":"Stop all computer use in the menu bar",
            "visible":self.panels.iter().filter(|p|p.panel.isVisible()).map(|p|p.snapshot(true)).collect::<Vec<_>>(),
            "recent":self.recent,"announced":announced})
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
            self.recent.clear();
            return false;
        }
        let now = Instant::now();
        let recent = &mut self.recent;
        self.panels.retain(|p| {
            if p.expires > now {
                true
            } else {
                recent.push(p.snapshot(false));
                false
            }
        });
        if self.recent.len() > 32 {
            self.recent.drain(..self.recent.len() - 32);
        }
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
                        "{} finished using {}",
                        old.client,
                        old.app_name.as_deref().unwrap_or("the app")
                    ),
                    "finish",
                    &old,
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
                        "{} is using {} · Stop all computer use in the menu bar",
                        task.client,
                        task.app_name.as_deref().unwrap_or("an app")
                    ),
                    "start",
                    task,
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
    fn show(
        &mut self,
        text: &str,
        kind: &'static str,
        task: &ActivityTask,
        entries: &[ActivityEntry],
        settings: &Value,
    ) {
        let Some(mtm) = MainThreadMarker::new() else {
            return;
        };
        if self.panels.len() >= 3 {
            let old = self.panels.remove(0);
            self.recent.push(old.snapshot(false));
            if self.recent.len() > 32 {
                self.recent.remove(0);
            }
        }
        let screens = NSScreen::screens(mtm);
        let primary = screens
            .firstObject()
            .map(|s| s.frame().size.height)
            .unwrap_or(0.);
        let target = entries
            .iter()
            .rev()
            .find(|r| r.app_pid == task.app_pid)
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
            expires: Instant::now()
                + if kind == "start" {
                    Duration::from_secs(4)
                } else {
                    Duration::from_millis(2500)
                },
            text: text.into(),
            kind,
            session: task.session.clone(),
            client: task.client.clone(),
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
