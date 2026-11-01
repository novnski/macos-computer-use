//! Nonactivating, click-through AppKit panels. One cursor per session; no work while idle.
use core_foundation::{
    array::CFArray,
    base::{CFType, TCFType},
    dictionary::CFDictionary,
    number::CFNumber,
    string::CFString,
};
use mcu_engine::{ActivityEntry, now_ms};
use objc2::{AnyThread, MainThreadMarker, MainThreadOnly, rc::Retained};
use objc2_app_kit::{
    NSBackingStoreType, NSBezierPath, NSColor, NSFont, NSImage, NSImageView, NSPanel, NSScreen,
    NSTextField, NSView, NSWindowOrderingMode, NSWindowSharingType, NSWindowStyleMask, NSWorkspace,
};
use objc2_foundation::{NSNumber, NSPoint, NSRect, NSSize, NSString};
use objc2_quartz_core::{CABasicAnimation, CAMediaTiming};
use serde_json::Value;
use std::collections::{HashMap, HashSet};

struct Cursor {
    panel: Retained<NSPanel>,
    shadow: Option<Retained<NSPanel>>,
    style: String,
    id: String,
    window: i64,
    bounds: [f64; 4],
    invalid: bool,
}
impl Drop for Cursor {
    fn drop(&mut self) {
        self.panel.close();
        if let Some(shadow) = &self.shadow {
            shadow.close();
        }
    }
}
impl Cursor {
    fn hide(&self) {
        self.panel.orderOut(None);
        if let Some(shadow) = &self.shadow {
            shadow.orderOut(None);
        }
    }
}
#[derive(Default)]
pub struct Cursors {
    panels: HashMap<String, Cursor>,
    colors: crate::cursor_color::Colors,
}
pub(crate) struct Window {
    pub id: i64,
    pub pid: i32,
    pub bounds: [f64; 4],
}
pub(crate) fn windows() -> Vec<Window> {
    let Some(array) = core_graphics::window::copy_window_info(
        core_graphics::window::kCGWindowListOptionOnScreenOnly
            | core_graphics::window::kCGWindowListExcludeDesktopElements,
        0,
    ) else {
        return Vec::new();
    };
    let array: CFArray<CFType> =
        unsafe { CFArray::wrap_under_get_rule(array.as_concrete_TypeRef()) };
    array
        .iter()
        .filter_map(|value| {
            let dict = value.downcast::<CFDictionary>()?;
            let dict: CFDictionary<CFString, CFType> =
                unsafe { CFDictionary::wrap_under_get_rule(dict.as_concrete_TypeRef()) };
            let number = |name: &str| {
                dict.find(CFString::new(name))
                    .and_then(|v| v.downcast::<CFNumber>())
                    .and_then(|n| n.to_i64())
            };
            if number("kCGWindowLayer") != Some(0) {
                return None;
            }
            let bounds = dict
                .find(CFString::new("kCGWindowBounds"))?
                .downcast::<CFDictionary>()?;
            let bounds: CFDictionary<CFString, CFType> =
                unsafe { CFDictionary::wrap_under_get_rule(bounds.as_concrete_TypeRef()) };
            let n = |name: &str| {
                bounds
                    .find(CFString::new(name))
                    .and_then(|v| v.downcast::<CFNumber>())
                    .and_then(|n| n.to_f64())
            };
            Some(Window {
                id: number("kCGWindowNumber")?,
                pid: number("kCGWindowOwnerPID")? as i32,
                bounds: [n("X")?, n("Y")?, n("Width")?, n("Height")?],
            })
        })
        .take(512)
        .collect()
}
pub(crate) fn image(mtm: MainThreadMarker, color: &NSColor) -> Retained<NSImage> {
    let image = NSImage::initWithSize(NSImage::alloc(), NSSize::new(34., 42.));
    #[allow(deprecated)]
    image.lockFocus();
    let path = NSBezierPath::bezierPath();
    path.moveToPoint(NSPoint::new(5., 37.));
    path.lineToPoint(NSPoint::new(9., 5.));
    path.lineToPoint(NSPoint::new(17., 15.));
    path.lineToPoint(NSPoint::new(30., 18.));
    path.closePath();
    NSColor::blackColor().setStroke();
    path.setLineWidth(4.);
    path.stroke();
    NSColor::whiteColor().setStroke();
    path.setLineWidth(2.5);
    path.stroke();
    color.setFill();
    path.fill();
    #[allow(deprecated)]
    image.unlockFocus();
    let _ = mtm;
    image
}
impl Cursors {
    pub fn snapshot(&self, settings: &Value) -> Value {
        serde_json::json!(self.panels.iter().map(|(session,c)|serde_json::json!({"session":session,"shown":c.panel.isVisible(),"windowId":c.panel.windowNumber(),"targetWindowId":c.window,"scale":settings["cursorScale"],"shadowVisible":c.shadow.as_ref().is_some_and(|s|s.isVisible())})).collect::<Vec<_>>())
    }
    pub fn hide(&mut self) {
        for (_, cursor) in self.panels.drain() {
            cursor.hide();
        }
        self.colors.clear();
    }
    pub fn update(
        &mut self,
        entries: &[ActivityEntry],
        settings: &Value,
        paused: bool,
        tasks: &[mcu_engine::ActivityTask],
    ) -> bool {
        if paused
            || settings["rustCursorEnabled"] == false
            || std::env::var("MACOS_COMPUTER_USE_ACTIVITY").as_deref() == Ok("off")
        {
            self.hide();
            return false;
        }
        let Some(mtm) = MainThreadMarker::new() else {
            return false;
        };
        let now = now_ms();
        let mut latest = HashMap::new();
        for entry in entries {
            latest.insert(entry.session.as_str(), entry);
        }
        let color_sessions = tasks
            .iter()
            .map(|r| r.session.as_str())
            .collect::<HashSet<_>>();
        self.colors.retain(&color_sessions);
        let mut entries: Vec<_> = latest
            .values()
            .filter(|row| {
                row.target.is_some()
                    && row.app_pid.is_some()
                    && row.window_bounds.is_some()
                    && row.state != "stopped"
                    && now >= row.started_ms
                    && now.saturating_sub(row.started_ms) < 300_000
                    && (matches!(row.state.as_str(), "waiting" | "acting")
                        || now.saturating_sub(row.started_ms + row.duration_ms) < 30_000)
            })
            .take(16)
            .copied()
            .collect();
        entries.sort_by_key(|r| r.started_ms);
        let keep: HashSet<_> = entries.iter().map(|r| r.session.as_str()).collect();
        self.panels.retain(|session, cursor| {
            if keep.contains(session.as_str()) {
                true
            } else {
                cursor.hide();
                false
            }
        });
        if entries.is_empty() {
            return false;
        }
        let reduced = reduce_motion();
        let current = windows();
        let primary_height = NSScreen::screens(mtm)
            .firstObject()
            .map(|s| s.frame().size.height)
            .unwrap_or(0.);
        let scale = settings["cursorScale"]
            .as_f64()
            .filter(|v| v.is_finite())
            .unwrap_or(1.)
            .clamp(0.75, 1.75);
        for row in entries {
            let rect = row.target.expect("target filtered");
            let original = row.window_bounds.expect("window bounds filtered");
            let known = self.panels.get(&row.session).map(|c| c.window);
            let Some(window) = current.iter().find(|w| {
                (known == Some(w.id)
                    || row.window_bounds.is_some_and(|b| {
                        [b.x, b.y, b.width, b.height]
                            .iter()
                            .zip(w.bounds)
                            .all(|(expected, actual)| (*expected - actual).abs() < 2.0)
                    }))
                    && w.pid == row.app_pid.unwrap_or(0)
            }) else {
                if let Some(cursor) = self.panels.remove(&row.session) {
                    cursor.hide();
                }
                continue;
            };
            let x = rect.x + rect.width / 2. + window.bounds[0] - original.x;
            let y = rect.y + rect.height / 2. + window.bounds[1] - original.y;
            if x < window.bounds[0]
                || y < window.bounds[1]
                || x >= window.bounds[0] + window.bounds[2]
                || y >= window.bounds[1] + window.bounds[3]
            {
                if let Some(cursor) = self.panels.remove(&row.session) {
                    cursor.hide();
                }
                continue;
            }
            let style = format!(
                "{}:{}:{}:{}:{}:{}:{}:{}",
                row.state,
                scale,
                settings["cursorLabel"],
                settings["windowShadow"],
                settings["cursorColor"],
                reduced,
                settings["cursorThinking"],
                settings["clickRipples"]
            );
            if let Some(cursor) = self.panels.get_mut(&row.session) {
                if cursor.id == row.id {
                    if cursor.window != window.id || cursor.bounds != window.bounds {
                        cursor.invalid = true;
                        cursor.bounds = window.bounds;
                        cursor.style.clear();
                        cursor.hide();
                        continue;
                    }
                    if cursor.invalid {
                        cursor.invalid = false;
                    }
                    if cursor.style == style {
                        cursor.panel.orderWindow_relativeTo(
                            NSWindowOrderingMode::Above,
                            window.id as isize,
                        );
                        if let Some(shadow) = &cursor.shadow {
                            shadow.orderWindow_relativeTo(
                                NSWindowOrderingMode::Below,
                                window.id as isize,
                            );
                        }
                        continue;
                    }
                }
                cursor.hide();
            }
            let color = self.colors.color(&row.session, settings);
            let label = if settings["cursorLabel"] == "none" {
                String::new()
            } else {
                format!(
                    "{}{}",
                    row.client.chars().take(24).collect::<String>(),
                    if settings["cursorLabel"] == "client_app" {
                        format!(" · {}", row.app_name.as_deref().unwrap_or("App"))
                    } else {
                        String::new()
                    },
                )
            };
            let width = if label.is_empty() {
                36. * scale
            } else {
                270. * scale
            };
            let height = 44. * scale;
            let panel = NSPanel::initWithContentRect_styleMask_backing_defer(
                NSPanel::alloc(mtm),
                NSRect::new(
                    NSPoint::new(x - 5. * scale, primary_height - y - 37. * scale),
                    NSSize::new(width, height),
                ),
                NSWindowStyleMask::Borderless | NSWindowStyleMask::NonactivatingPanel,
                NSBackingStoreType::Buffered,
                false,
            );
            // Rust retains the panel; AppKit must not release it again from close.
            unsafe {
                panel.setReleasedWhenClosed(false);
            }
            panel.setFloatingPanel(false);
            panel.setBecomesKeyOnlyIfNeeded(true);
            panel.setOpaque(false);
            panel.setBackgroundColor(Some(&NSColor::clearColor()));
            panel.setIgnoresMouseEvents(true);
            panel.setHasShadow(false);
            panel.setHidesOnDeactivate(false);
            panel.setSharingType(NSWindowSharingType::None);
            panel.setLevel(0);
            panel.setTitle(&NSString::from_str("Computer Use agent cursor"));
            let view = NSView::initWithFrame(
                NSView::alloc(mtm),
                NSRect::new(NSPoint::new(0., 0.), NSSize::new(width, height)),
            );
            let arrow = NSImageView::initWithFrame(
                NSImageView::alloc(mtm),
                NSRect::new(NSPoint::new(0., 0.), NSSize::new(34. * scale, 42. * scale)),
            );
            arrow.setImage(Some(&image(mtm, &color)));
            view.addSubview(&arrow);
            if !label.is_empty() {
                let text = NSTextField::labelWithString(&NSString::from_str(&label), mtm);
                text.setFrame(NSRect::new(
                    NSPoint::new(30. * scale, 7. * scale),
                    NSSize::new(width - 32. * scale, 22. * scale),
                ));
                text.setFont(Some(&NSFont::systemFontOfSize(11. * scale)));
                text.setTextColor(Some(&NSColor::labelColor()));
                text.setDrawsBackground(true);
                text.setBackgroundColor(Some(
                    &NSColor::windowBackgroundColor().colorWithAlphaComponent(0.98),
                ));
                text.setWantsLayer(true);
                if let Some(layer) = text.layer() {
                    layer.setCornerRadius(10. * scale);
                    layer.setMasksToBounds(true);
                    layer.setBorderWidth(0.5);
                    layer.setBorderColor(Some(&NSColor::separatorColor().CGColor()));
                }
                view.addSubview(&text);
            }
            if !reduced
                && matches!(row.state.as_str(), "waiting" | "finished")
                && settings["cursorThinking"] == true
            {
                arrow.setWantsLayer(true);
                if let Some(layer) = arrow.layer() {
                    let animation = CABasicAnimation::animationWithKeyPath(Some(
                        &NSString::from_str("transform.translation.y"),
                    ));
                    unsafe {
                        animation.setFromValue(Some(&NSNumber::numberWithDouble(0.)));
                        animation.setToValue(Some(&NSNumber::numberWithDouble(1.5)));
                    }
                    animation.setDuration(0.8);
                    animation.setAutoreverses(true);
                    animation.setRepeatCount(f32::INFINITY);
                    layer.addAnimation_forKey(&animation, Some(&NSString::from_str("thinking")));
                }
            }
            if !reduced
                && row.state == "acting"
                && settings["clickRipples"] == true
                && matches!(row.operation.as_str(), "click" | "press" | "browser.click")
            {
                let ring = NSView::initWithFrame(
                    NSView::alloc(mtm),
                    NSRect::new(
                        NSPoint::new(-9. * scale, 23. * scale),
                        NSSize::new(28. * scale, 28. * scale),
                    ),
                );
                ring.setWantsLayer(true);
                if let Some(layer) = ring.layer() {
                    layer.setCornerRadius(14. * scale);
                    layer.setBorderWidth(2.);
                    layer.setBorderColor(Some(&color.CGColor()));
                    layer.setOpacity(0.);
                    let fade = CABasicAnimation::animationWithKeyPath(Some(&NSString::from_str(
                        "opacity",
                    )));
                    unsafe {
                        fade.setFromValue(Some(&NSNumber::numberWithDouble(0.9)));
                        fade.setToValue(Some(&NSNumber::numberWithDouble(0.)));
                    }
                    fade.setDuration(0.35);
                    layer.addAnimation_forKey(&fade, Some(&NSString::from_str("press")));
                }
                view.addSubview(&ring);
            }
            panel.setContentView(Some(&view));
            panel.orderWindow_relativeTo(NSWindowOrderingMode::Above, window.id as isize);
            let shadow = if settings["windowShadow"] == true {
                let [x, y, w, h] = window.bounds;
                let shadow = NSPanel::initWithContentRect_styleMask_backing_defer(
                    NSPanel::alloc(mtm),
                    NSRect::new(NSPoint::new(x, primary_height - y - h), NSSize::new(w, h)),
                    NSWindowStyleMask::Borderless | NSWindowStyleMask::NonactivatingPanel,
                    NSBackingStoreType::Buffered,
                    false,
                );
                unsafe {
                    shadow.setReleasedWhenClosed(false);
                }
                shadow.setFloatingPanel(false);
                shadow.setBecomesKeyOnlyIfNeeded(true);
                shadow.setOpaque(false);
                shadow.setBackgroundColor(Some(&color.colorWithAlphaComponent(0.18)));
                shadow.setIgnoresMouseEvents(true);
                shadow.setHasShadow(true);
                shadow.setHidesOnDeactivate(false);
                shadow.setSharingType(NSWindowSharingType::None);
                shadow.setLevel(0);
                shadow.setTitle(&NSString::from_str("Computer Use window shadow"));
                shadow.orderWindow_relativeTo(NSWindowOrderingMode::Below, window.id as isize);
                Some(shadow)
            } else {
                None
            };
            self.panels.insert(
                row.session.clone(),
                Cursor {
                    panel,
                    shadow,
                    style,
                    id: row.id.clone(),
                    window: window.id,
                    bounds: window.bounds,
                    invalid: false,
                },
            );
        }
        !self.panels.is_empty()
    }
}
impl Drop for Cursors {
    fn drop(&mut self) {
        self.hide();
    }
}
pub fn reduce_motion() -> bool {
    (std::env::var("MACOS_COMPUTER_USE_E2E_VM").as_deref() == Ok("1")
        && std::env::var("MACOS_COMPUTER_USE_E2E_REDUCE_MOTION").as_deref() == Ok("1"))
        || unsafe {
            objc2::msg_send![
                &*NSWorkspace::sharedWorkspace(),
                accessibilityDisplayShouldReduceMotion
            ]
        }
}
