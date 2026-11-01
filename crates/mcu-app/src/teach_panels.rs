//! Anchored, session-owned teaching panels with real native geometry/focus/close readback.
use crate::native_ui::{
    Action,
    widgets::{Target, rect},
};
use futures::channel::mpsc::UnboundedSender;
use gpui::Global;
use mcu_engine::LocalEngine;
use objc2::{MainThreadMarker, MainThreadOnly, rc::Retained};
use objc2_app_kit::{
    NSAccessibility, NSApplication, NSButton, NSColor, NSFont, NSPanel, NSScreen, NSTextField,
    NSView, NSWindowOrderingMode, NSWindowSharingType, NSWorkspace,
};
use objc2_foundation::{NSRect, NSString};
use serde_json::{Value, json};
use std::collections::HashMap;
struct Panel {
    window: Retained<NSPanel>,
    highlight: Option<Retained<NSPanel>>,
    session: String,
    id: String,
    engine: LocalEngine,
    targets: Vec<Retained<Target>>,
    buttons: HashMap<String, Retained<NSButton>>,
    initial_window: [f64; 4],
}
impl Drop for Panel {
    fn drop(&mut self) {
        self.window.orderOut(None);
        self.window.close();
        if let Some(highlight) = &self.highlight {
            highlight.orderOut(None);
            highlight.close();
        }
        self.engine
            .acknowledge_teach_panel_closed(&self.id, &self.session);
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
        let windows = if requests.is_empty() {
            Vec::new()
        } else {
            crate::cursors::windows()
        };
        for request in requests {
            let target = windows.iter().find(|w| {
                w.pid == request.app_pid
                    && request
                        .window_id
                        .map(|id| w.id == i64::from(id))
                        .unwrap_or_else(|| {
                            let a = request.anchor;
                            a.x >= w.bounds[0]
                                && a.y >= w.bounds[1]
                                && a.x + a.width <= w.bounds[0] + w.bounds[2] + 2.
                                && a.y + a.height <= w.bounds[1] + w.bounds[3] + 2.
                        })
            });
            let Some(target) = target else {
                if let Some(panel) = self.panels.get(&request.id) {
                    panel.window.orderOut(None);
                    if let Some(highlight) = &panel.highlight {
                        highlight.orderOut(None);
                    }
                }
                continue;
            };
            if !self.panels.contains_key(&request.id) {
                let panel = crate::native_panels::panel(rect(0., 0., 380., 224.), mtm);
                unsafe {
                    panel.setReleasedWhenClosed(false);
                }
                panel.setHidesOnDeactivate(false);
                panel.setSharingType(NSWindowSharingType::None);
                panel.setHasShadow(true);
                panel.setBackgroundColor(Some(&NSColor::windowBackgroundColor()));
                panel.setTitle(&NSString::from_str("macOS Computer Use Teach"));
                let view = NSView::initWithFrame(NSView::alloc(mtm), rect(0., 0., 380., 224.));
                let step = NSTextField::labelWithString(&NSString::from_str(&request.step), mtm);
                step.setFrame(rect(16., 196., 348., 18.));
                step.setFont(Some(&NSFont::systemFontOfSize(11.)));
                step.setTextColor(Some(&NSColor::secondaryLabelColor()));
                view.addSubview(&step);
                for (text, y, size, height) in [
                    (&request.title, 160., 17., 34.),
                    (&request.explanation, 100., 13., 58.),
                    (&request.next_preview, 62., 12., 34.),
                ] {
                    let label =
                        NSTextField::wrappingLabelWithString(&NSString::from_str(text), mtm);
                    label.setFrame(rect(16., y, 348., height));
                    label.setFont(Some(&NSFont::systemFontOfSize(size)));
                    view.addSubview(&label);
                }
                let mut targets = Vec::new();
                let mut buttons = HashMap::new();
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
                    let button =
                        crate::native_panels::button(rect(x, 16., 168., 30.), title, &target, mtm);
                    button.setAccessibilityIdentifier(Some(&NSString::from_str(&format!(
                        "macos-computer-use.teach.{choice}"
                    ))));
                    view.addSubview(&button);
                    buttons.insert(choice.into(), button);
                    targets.push(target);
                }
                panel.setContentView(Some(&view));
                let highlight = if request.highlight {
                    let panel = crate::native_panels::panel(rect(0., 0., 1., 1.), mtm);
                    unsafe {
                        panel.setReleasedWhenClosed(false);
                    }
                    panel.setIgnoresMouseEvents(true);
                    panel.setHasShadow(false);
                    panel.setHidesOnDeactivate(false);
                    panel.setOpaque(false);
                    panel.setBackgroundColor(Some(&NSColor::clearColor()));
                    panel.setSharingType(NSWindowSharingType::None);
                    panel.setTitle(&NSString::from_str("macOS Computer Use Teach Highlight"));
                    Some(panel)
                } else {
                    None
                };
                self.panels.insert(
                    request.id.clone(),
                    Panel {
                        window: panel,
                        highlight,
                        session: request.session_id.clone(),
                        id: request.id.clone(),
                        engine: engine.clone(),
                        targets,
                        buttons,
                        initial_window: target.bounds,
                    },
                );
            }
            let Some(panel) = self.panels.get(&request.id) else {
                continue;
            };
            let screens = NSScreen::screens(mtm);
            let primary = screens
                .firstObject()
                .map(|s| s.frame().size.height)
                .unwrap_or(0.);
            let a = request.anchor;
            let ax = a.x + target.bounds[0] - panel.initial_window[0];
            let ay = a.y + target.bounds[1] - panel.initial_window[1];
            let anchor = rect(ax, primary - ay - a.height, a.width, a.height);
            let Some(screen) = screens
                .iter()
                .find(|s| {
                    let b = s.frame();
                    let x = anchor.origin.x + anchor.size.width / 2.;
                    let y = anchor.origin.y + anchor.size.height / 2.;
                    x >= b.origin.x
                        && x < b.origin.x + b.size.width
                        && y >= b.origin.y
                        && y < b.origin.y + b.size.height
                })
                .or_else(|| screens.firstObject())
            else {
                continue;
            };
            let (frame, placement) = place(anchor, screen.visibleFrame());
            panel.window.setFrame_display(frame, true);
            panel
                .window
                .orderWindow_relativeTo(NSWindowOrderingMode::Above, target.id as isize);
            panel.window.displayIfNeeded();
            if let Some(highlight) = &panel.highlight {
                let frame = rect(
                    anchor.origin.x - 4.,
                    anchor.origin.y - 4.,
                    anchor.size.width + 8.,
                    anchor.size.height + 8.,
                );
                highlight.setFrame_display(frame, true);
                highlight.setContentView(Some(&crate::native_panels::highlight(
                    rect(0., 0., frame.size.width, frame.size.height),
                    mtm,
                )));
                highlight.orderWindow_relativeTo(NSWindowOrderingMode::Above, target.id as isize);
                panel
                    .window
                    .orderWindow_relativeTo(NSWindowOrderingMode::Above, highlight.windowNumber());
            }
            let global = |r: NSRect| json!({"x":r.origin.x,"y":primary-r.origin.y-r.size.height,"width":r.size.width,"height":r.size.height});
            let buttons: serde_json::Map<String, Value> = panel
                .buttons
                .iter()
                .map(|(choice, button)| {
                    let in_window = button.convertRect_toView(button.bounds(), None);
                    (
                        choice.clone(),
                        global(panel.window.convertRectToScreen(in_window)),
                    )
                })
                .collect();
            let mut presentation = json!({"placement":placement,"panel":{"frame":global(panel.window.frame()),"windowNumber":panel.window.windowNumber()},"buttons":buttons,"display":screen.localizedName().to_string(),"workerIsActive":NSApplication::sharedApplication(mtm).isActive(),"panelIsKey":panel.window.isKeyWindow(),"frontmostPid":NSWorkspace::sharedWorkspace().frontmostApplication().map(|a|a.processIdentifier()).unwrap_or(0),"windowOnScreen":true});
            if let Some(highlight) = &panel.highlight {
                presentation["highlight"] = json!({"frame":global(highlight.frame()),"windowNumber":highlight.windowNumber(),"ignoresMouseEvents":highlight.ignoresMouseEvents()});
            }
            engine.report_teach_panel_focus(
                &request.id,
                &request.session_id,
                panel.window.isKeyWindow(),
                NSApplication::sharedApplication(mtm).isActive(),
            );
            let valid = engine.report_teach_panel_presentation(
                &request.id,
                &request.session_id,
                presentation,
            );
            let _ = &panel.targets;
            if !valid {
                self.panels.remove(&request.id);
            }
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
fn place(anchor: NSRect, area: NSRect) -> (NSRect, &'static str) {
    let (w, h, gap) = (380., 224., 12.);
    let x = (anchor.origin.x + (anchor.size.width - w) / 2.).clamp(
        area.origin.x + 8.,
        area.origin.x + (area.size.width - w - 8.).max(8.),
    );
    let y = (anchor.origin.y + (anchor.size.height - h) / 2.).clamp(
        area.origin.y + 8.,
        area.origin.y + (area.size.height - h - 8.).max(8.),
    );
    for (name, frame) in [
        ("below", rect(x, anchor.origin.y - gap - h, w, h)),
        (
            "above",
            rect(x, anchor.origin.y + anchor.size.height + gap, w, h),
        ),
        (
            "right",
            rect(anchor.origin.x + anchor.size.width + gap, y, w, h),
        ),
        ("left", rect(anchor.origin.x - gap - w, y, w, h)),
    ] {
        if frame.origin.x >= area.origin.x
            && frame.origin.y >= area.origin.y
            && frame.origin.x + w <= area.origin.x + area.size.width
            && frame.origin.y + h <= area.origin.y + area.size.height
        {
            return (frame, name);
        }
    }
    (rect(x, y, w, h), "clamped")
}
