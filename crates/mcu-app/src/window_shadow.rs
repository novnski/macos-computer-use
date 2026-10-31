//! The selected soft shadow is a static layer path below the controlled window, with no border.
use objc2::{MainThreadMarker, MainThreadOnly, rc::Retained};
use objc2_app_kit::{
    NSBezierPath, NSColor, NSPanel, NSView, NSWindowOrderingMode, NSWindowSharingType,
};
use objc2_foundation::{NSPoint, NSRect, NSSize, NSString};
pub fn build(
    bounds: [f64; 4],
    primary_height: f64,
    color: &NSColor,
    target: i64,
    mtm: MainThreadMarker,
) -> Retained<NSPanel> {
    let [x, y, w, h] = bounds;
    let margin = 40.;
    let panel = crate::native_panels::panel(
        NSRect::new(
            NSPoint::new(x - margin, primary_height - y - h - margin),
            NSSize::new(w + margin * 2., h + margin * 2.),
        ),
        mtm,
    );
    unsafe {
        panel.setReleasedWhenClosed(false);
    }
    panel.setOpaque(false);
    panel.setBackgroundColor(Some(&NSColor::clearColor()));
    panel.setHasShadow(false);
    panel.setIgnoresMouseEvents(true);
    panel.setHidesOnDeactivate(false);
    panel.setSharingType(NSWindowSharingType::None);
    panel.setLevel(0);
    panel.setTitle(&NSString::from_str("macOS Computer Use window shadow"));
    let view = NSView::initWithFrame(
        NSView::alloc(mtm),
        NSRect::new(
            NSPoint::new(0., 0.),
            NSSize::new(w + margin * 2., h + margin * 2.),
        ),
    );
    view.setWantsLayer(true);
    if let Some(layer) = view.layer() {
        layer.setMasksToBounds(false);
        let path = NSBezierPath::bezierPathWithRoundedRect_xRadius_yRadius(
            NSRect::new(NSPoint::new(margin, margin), NSSize::new(w, h)),
            10.,
            10.,
        );
        layer.setShadowPath(Some(&path.CGPath()));
        layer.setShadowColor(Some(&color.CGColor()));
        layer.setShadowOpacity(0.6);
        layer.setShadowRadius(16.);
        layer.setShadowOffset(NSSize::new(0., 0.));
    }
    panel.setContentView(Some(&view));
    panel.orderWindow_relativeTo(NSWindowOrderingMode::Below, target as isize);
    panel
}
