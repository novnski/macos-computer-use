//! Session-owned teaching panels. Buttons answer only the matching pending request.
use crate::native_ui::{
    Action,
    widgets::{Target, rect},
};
use futures::channel::mpsc::UnboundedSender;
use gpui::Global;
use mcu_engine::LocalEngine;
use objc2::{MainThreadMarker, MainThreadOnly, rc::Retained, sel};
use objc2_app_kit::{
    NSApplication, NSBackingStoreType, NSButton, NSColor, NSFont, NSPanel, NSScreen, NSTextField,
    NSView, NSWindowOrderingMode, NSWindowSharingType, NSWindowStyleMask,
};
use objc2_foundation::NSString;
use std::collections::HashMap;
struct Panel {
    window: Retained<NSPanel>,
    session: String,
    targets: Vec<Retained<Target>>,
}
impl Drop for Panel {
    fn drop(&mut self) {
        self.window.close();
    }
}
#[derive(Default)]
pub struct TeachPanels {
    panels: HashMap<String, Panel>,
}
impl Global for TeachPanels {}
impl TeachPanels {
    pub fn update(&mut self, engine: &LocalEngine, sender: &UnboundedSender<Action>) -> bool {
        let Some(mtm) = MainThreadMarker::new() else {
            return false;
        };
        let requests = engine.pending_teach_panels();
        self.panels
            .retain(|id, _| requests.iter().any(|r| r.id == *id));
        for request in requests {
            if !self.panels.contains_key(&request.id) {
                let panel = NSPanel::initWithContentRect_styleMask_backing_defer(
                    NSPanel::alloc(mtm),
                    rect(0., 0., 380., 208.),
                    NSWindowStyleMask::Borderless | NSWindowStyleMask::NonactivatingPanel,
                    NSBackingStoreType::Buffered,
                    false,
                );
                panel.setReleasedWhenClosed(false);
                panel.setHidesOnDeactivate(false);
                panel.setBecomesKeyOnlyIfNeeded(true);
                panel.setSharingType(NSWindowSharingType::None);
                panel.setHasShadow(true);
                panel.setBackgroundColor(Some(&NSColor::windowBackgroundColor()));
                let view = NSView::initWithFrame(NSView::alloc(mtm), rect(0., 0., 380., 208.));
                for (text, y, size) in [
                    (&request.title, 166., 17.),
                    (&request.explanation, 100., 13.),
                    (&request.next_preview, 62., 12.),
                ] {
                    let label =
                        NSTextField::wrappingLabelWithString(&NSString::from_str(text), mtm);
                    label.setFrame(rect(16., y, 348., if y == 100. { 60. } else { 34. }));
                    label.setFont(Some(&NSFont::systemFontOfSize(size)));
                    view.addSubview(&label);
                }
                let mut targets = Vec::new();
                for (title, choice, x) in [
                    (&request.exit_label, "exit", 16.),
                    (&request.next_label, "next", 196.),
                ] {
                    let target = Target::new(
                        sender.clone(),
                        Action::TeachAnswer(
                            request.id.clone(),
                            request.session_id.clone(),
                            choice.into(),
                        ),
                        mtm,
                    );
                    let button = unsafe {
                        NSButton::buttonWithTitle_target_action(
                            &NSString::from_str(title),
                            Some(&target),
                            Some(sel!(invoke:)),
                            mtm,
                        )
                    };
                    button.setFrame(rect(x, 16., 168., 30.));
                    view.addSubview(&button);
                    targets.push(target);
                }
                panel.setContentView(Some(&view));
                self.panels.insert(
                    request.id.clone(),
                    Panel {
                        window: panel,
                        session: request.session_id.clone(),
                        targets,
                    },
                );
            }
            let Some(panel) = self.panels.get(&request.id) else {
                continue;
            };
            // Resolve current bounds/order from the same on-screen window metadata as cursors.
            let windows = crate::cursors::windows();
            let target = request.window_id.and_then(|id| {
                windows
                    .iter()
                    .find(|w| w.id == i64::from(id) && w.pid == request.app_pid)
            });
            let Some(target) = target else {
                panel.window.orderOut(None);
                continue;
            };
            let primary = NSScreen::screens(mtm)
                .firstObject()
                .map(|s| s.frame().size.height)
                .unwrap_or(0.);
            let anchor = &target.bounds;
            let screen = NSScreen::screens(mtm)
                .iter()
                .find(|s| {
                    let b = s.frame();
                    anchor[0] + anchor[2] / 2. >= b.origin.x
                        && anchor[0] + anchor[2] / 2. < b.origin.x + b.size.width
                })
                .map(|s| s.visibleFrame())
                .unwrap_or_else(|| rect(0., 0., 1440., 900.));
            let x = (anchor[0] + anchor[2] - 380.).clamp(
                screen.origin.x,
                screen.origin.x + (screen.size.width - 380.).max(0.),
            );
            let y = (primary - anchor[1] - anchor[3] - 216.).clamp(
                screen.origin.y,
                screen.origin.y + (screen.size.height - 208.).max(0.),
            );
            panel.window.setFrame_display(rect(x, y, 380., 208.), true);
            panel
                .window
                .orderWindow_relativeTo(NSWindowOrderingMode::Above, target.id as isize);
            engine.report_teach_panel_focus(
                &request.id,
                &request.session_id,
                panel.window.isKeyWindow(),
                NSApplication::sharedApplication(mtm).isActive(),
            );
            let _ = &panel.targets;
        }
        !self.panels.is_empty()
    }
    pub fn answer(&mut self, engine: &LocalEngine, id: &str, session: &str, choice: &str) {
        if let Some(panel) = self.panels.get(id).filter(|p| p.session == session)
            && let Some(mtm) = MainThreadMarker::new()
        {
            engine.report_teach_panel_focus(
                id,
                session,
                panel.window.isKeyWindow(),
                NSApplication::sharedApplication(mtm).isActive(),
            );
        }
        if engine.answer_teach_panel(id, session, choice) {
            self.panels.remove(id);
        }
    }
}
