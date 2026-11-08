//! Restoration evidence for a foreground lease: the user's focused element and the pointer.
use super::*;

impl ForegroundLease {
    /// The user's focused element: same, re-focused through AXFocused, or reported missing.
    pub(super) fn restore_element(&self, app_restored: bool) -> &'static str {
        let (Some(pid), Some(expected)) = (self.previous_pid, self.previous_element.as_ref())
        else {
            return if self.previous_pid.is_some() {
                "missing"
            } else {
                "not_applicable"
            };
        };
        if !app_restored {
            return "unconfirmed";
        }
        let same = || {
            focused_element(pid).is_some_and(|current| {
                // SAFETY: both retained AXUIElements remain alive through the comparison.
                unsafe { CFEqual(current.as_CFTypeRef(), expected.as_CFTypeRef()) != 0 }
            })
        };
        if same() {
            return "same";
        }
        let _ = expected.set_attribute(
            &AXAttribute::<CFType>::new(&CFString::from_static_string("AXFocused")),
            core_foundation::boolean::CFBoolean::true_value().as_CFType(),
        );
        std::thread::sleep(Duration::from_millis(50));
        if same() { "refocused" } else { "unconfirmed" }
    }

    /// Warp the pointer back only if it moved during the lease and the user did not move it;
    /// never warp when it is unchanged. User movement wins.
    pub(super) fn restore_pointer(&self, skipped: bool) -> &'static str {
        let Some(before) = self.pointer_before else {
            return "unavailable";
        };
        let near = |point: core_graphics::geometry::CGPoint| {
            (point.x - before.x).abs() <= 1.5 && (point.y - before.y).abs() <= 1.5
        };
        let Ok(now) = crate::native::hardware_pointer_location() else {
            return "unavailable";
        };
        if near(now) {
            return "unchanged";
        }
        if skipped || pointer_input_counter() != self.pointer_input_before {
            return "user_moved";
        }
        if core_graphics::display::CGDisplay::warp_mouse_cursor_position(before).is_err() {
            return "unconfirmed";
        }
        std::thread::sleep(Duration::from_millis(30));
        match crate::native::hardware_pointer_location() {
            Ok(point) if near(point) => "restored",
            _ => "unconfirmed",
        }
    }
}

pub(super) fn focused_element(pid: i32) -> Option<AXUIElement> {
    let root = AXUIElement::application(pid);
    let _ = root.set_messaging_timeout(1.0);
    root.attribute(&AXAttribute::<CFType>::new(&CFString::from_static_string(
        "AXFocusedUIElement",
    )))
    .ok()
    .and_then(|value| value.downcast::<AXUIElement>())
}

/// HID pointer movement, drags and scrolls. Synthetic warps do not count, so a changed value
/// means the user moved the pointer.
pub(super) fn pointer_input_counter() -> u32 {
    [5_u32, 6, 7, 22, 27].iter().fold(0_u32, |sum, event_type| {
        sum.wrapping_add(hid_counter(*event_type))
    })
}
