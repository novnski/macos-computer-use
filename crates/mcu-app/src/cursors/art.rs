use objc2::{AnyThread, MainThreadMarker, rc::Retained};
use objc2_app_kit::{NSBezierPath, NSColor, NSImage};
use objc2_foundation::{NSPoint, NSSize};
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
