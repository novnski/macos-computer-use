use objc2::{MainThreadMarker, MainThreadOnly};
use objc2_app_kit::{NSAlert, NSTextField};
use objc2_foundation::{NSPoint, NSRect, NSSize, NSString};

/// Only called from an explicit operator click. Never part of startup or an agent request.
pub fn text(title: &str, detail: &str, value: &str) -> Option<String> {
    let mtm = MainThreadMarker::new()?;
    let alert = NSAlert::new(mtm);
    alert.setMessageText(&NSString::from_str(title));
    alert.setInformativeText(&NSString::from_str(detail));
    let field = NSTextField::initWithFrame(
        NSTextField::alloc(mtm),
        NSRect::new(NSPoint::new(0., 0.), NSSize::new(460., 72.)),
    );
    field.setStringValue(&NSString::from_str(value));
    alert.setAccessoryView(Some(&field));
    alert.addButtonWithTitle(&NSString::from_str("Save"));
    alert.addButtonWithTitle(&NSString::from_str("Cancel"));
    if alert.runModal() == 1000 {
        Some(field.stringValue().to_string())
    } else {
        None
    }
}
pub fn confirm(title: &str, detail: &str) -> bool {
    let Some(mtm) = MainThreadMarker::new() else {
        return false;
    };
    let alert = NSAlert::new(mtm);
    alert.setMessageText(&NSString::from_str(title));
    alert.setInformativeText(&NSString::from_str(detail));
    alert.addButtonWithTitle(&NSString::from_str(if title.starts_with("Reset") {
        "Reset Settings"
    } else {
        "Clear History"
    }));
    alert.addButtonWithTitle(&NSString::from_str("Cancel"));
    alert.runModal() == 1000
}
