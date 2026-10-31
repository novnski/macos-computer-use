//! Design4B disc: outline idle, cut-out dart active, outlined pause. Static template images.
use objc2::rc::Retained;
use objc2::{AnyThread, MainThreadMarker};
use objc2_app_kit::{NSBezierPath, NSColor, NSImage, NSWindingRule};
use objc2_foundation::{NSPoint, NSRect, NSSize};
pub fn image(active: bool, paused: bool, _mtm: MainThreadMarker) -> Retained<NSImage> {
    let image = NSImage::initWithSize(NSImage::alloc(), NSSize::new(19., 18.));
    #[allow(deprecated)]
    image.lockFocus();
    NSColor::blackColor().setFill();
    NSColor::blackColor().setStroke();
    let disc = NSBezierPath::bezierPathWithOvalInRect(NSRect::new(
        NSPoint::new(2., 1.5),
        NSSize::new(15., 15.),
    ));
    if paused {
        disc.setLineWidth(1.2);
        disc.stroke();
        for x in [7., 10.5] {
            NSBezierPath::bezierPathWithRect(NSRect::new(
                NSPoint::new(x, 5.),
                NSSize::new(1.5, 8.),
            ))
            .fill();
        }
    } else {
        let dart = NSBezierPath::bezierPath();
        dart.moveToPoint(NSPoint::new(7., 13.));
        dart.lineToPoint(NSPoint::new(7.8, 5.));
        dart.lineToPoint(NSPoint::new(10., 8.));
        dart.lineToPoint(NSPoint::new(13., 9.));
        dart.closePath();
        if active {
            disc.appendBezierPath(&dart);
            disc.setWindingRule(NSWindingRule::EvenOdd);
            disc.fill();
        } else {
            disc.setLineWidth(1.2);
            disc.stroke();
            dart.fill();
        }
    }
    #[allow(deprecated)]
    image.unlockFocus();
    image.setTemplate(true);
    image
}
