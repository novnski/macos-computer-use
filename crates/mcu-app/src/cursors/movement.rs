//! Cursor updates stay on the presentation queue; action dispatch never waits for animation.
use super::{Cursor, Window};
use mcu_engine::ActivityEntry;
use objc2::{MainThreadMarker, MainThreadOnly};
use objc2_app_kit::{
    NSAnimatablePropertyContainer, NSAnimationContext, NSColor, NSPanel, NSView,
    NSWindowOrderingMode,
};
use objc2_foundation::{NSNumber, NSPoint, NSRect, NSSize, NSString};
use objc2_quartz_core::{CABasicAnimation, CAMediaTiming};

#[derive(Default)]
pub(super) struct Previous {
    frame: Option<NSRect>,
    visible: bool,
    same_action: bool,
    last_move: Option<&'static str>,
    last_move_ms: u64,
}

/// Keep a visible old cursor in place until the new action finishes. Rebuild only when
/// the action or its appearance changes; ordinary monitor ticks merely restore ordering.
pub(super) fn prepare(
    cursor: Option<&mut Cursor>,
    row: &ActivityEntry,
    window: &Window,
    style: &str,
) -> Option<Previous> {
    let Some(cursor) = cursor else {
        return Some(Previous::default());
    };
    let same_action = cursor.id == row.id;
    if !same_action
        && matches!(row.state.as_str(), "waiting" | "acting")
        && cursor.panel.isVisible()
        && cursor.panel.alphaValue() > 0.
    {
        return None;
    }
    if same_action {
        if cursor.window != window.id || cursor.bounds != window.bounds {
            cursor.invalid = true;
            cursor.bounds = window.bounds;
            cursor.style.clear();
            cursor.hide();
            return None;
        }
        if cursor.invalid {
            cursor.invalid = false;
        }
        if cursor.style == style {
            cursor
                .panel
                .orderWindow_relativeTo(NSWindowOrderingMode::Above, window.id as isize);
            if let Some(shadow) = &cursor.shadow {
                shadow.orderWindow_relativeTo(NSWindowOrderingMode::Below, window.id as isize);
            }
            return None;
        }
    }
    let previous = Previous {
        frame: Some(cursor.panel.frame()),
        visible: cursor.panel.isVisible() && cursor.panel.alphaValue() > 0.,
        same_action,
        last_move: Some(cursor.last_move),
        last_move_ms: cursor.last_move_ms,
    };
    cursor.hide();
    Some(previous)
}

pub(super) fn initial_frame(previous: &Previous, destination: NSRect, reduced: bool) -> NSRect {
    if previous.visible
        && !previous.same_action
        && !reduced
        && let Some(frame) = previous.frame
    {
        return NSRect::new(frame.origin, destination.size);
    }
    destination
}

pub(super) fn finish(
    panel: &NSPanel,
    previous: Previous,
    destination: NSRect,
    reduced: bool,
    now: u64,
) -> (&'static str, u64) {
    if previous.same_action {
        return if previous.visible {
            (previous.last_move.unwrap_or("jump"), previous.last_move_ms)
        } else {
            ("jump", now)
        };
    }
    if previous.visible && !reduced {
        NSAnimationContext::beginGrouping();
        NSAnimationContext::currentContext().setDuration(0.14);
        panel.animator().setFrame_display(destination, true);
        NSAnimationContext::endGrouping();
        ("glide", now)
    } else {
        ("jump", now)
    }
}

pub(super) fn thinking_ring(
    view: &NSView,
    color: &NSColor,
    scale: f64,
    reduced: bool,
    mtm: MainThreadMarker,
) {
    let ring = NSView::initWithFrame(
        NSView::alloc(mtm),
        NSRect::new(
            NSPoint::new(-6. * scale, 24. * scale),
            NSSize::new(22. * scale, 22. * scale),
        ),
    );
    ring.setWantsLayer(true);
    if let Some(layer) = ring.layer() {
        layer.setCornerRadius(11. * scale);
        layer.setBorderWidth(2.);
        layer.setBorderColor(Some(&color.CGColor()));
        layer.setOpacity(0.45);
        if !reduced {
            let breathe =
                CABasicAnimation::animationWithKeyPath(Some(&NSString::from_str("opacity")));
            unsafe {
                breathe.setFromValue(Some(&NSNumber::numberWithDouble(0.45)));
                breathe.setToValue(Some(&NSNumber::numberWithDouble(0.8)));
            }
            breathe.setDuration(0.8);
            breathe.setAutoreverses(true);
            breathe.setRepeatCount(f32::INFINITY);
            layer.addAnimation_forKey(&breathe, Some(&NSString::from_str("thinking.ring")));
        }
    }
    view.addSubview(&ring);
}
