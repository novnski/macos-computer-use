#[link(name = "CoreGraphics", kind = "framework")]
unsafe extern "C" {
    fn CGEventSourceFlagsState(state: i32) -> u64;
    fn CGEventSourceSecondsSinceLastEventType(state: i32, event: u32) -> f64;
}

pub(super) fn input_runtime_status() -> Result<serde_json::Value, EngineError> {
    let point = hardware_pointer_location()?;
    let sky = skylight_pointer();
    let flags = unsafe { CGEventSourceFlagsState(0) } & 0x1e0000;
    let moved =
        unsafe { CGEventSourceSecondsSinceLastEventType(1, CGEventType::MouseMoved as u32) };
    Ok(serde_json::json!({
        "hardwarePointer":{"x":point.x,"y":point.y},"frontmostPid":super::app_activation::frontmost_pid().unwrap_or(0),"modifierFlags":flags,
        "secondsSinceUserPointerMove":if moved.is_finite(){Some(moved)}else{None},
        "pointerInput":{"routes":["pid","skylight","skylight_primer"],"skylight":{"available":sky.is_some(),"aliasesCoreGraphics":sky.is_some_and(|sky|sky.aliases_core_graphics)},"defaults":{"appkit":{"route":"pid","backgroundCommand":false},"chromium":{"route":if sky.is_some(){"skylight"}else{"pid"},"backgroundCommand":false}}},
        "clipboardIdentity":super::clipboard_runtime_status(),
        "inputPolicy":input_policy_runtime_status(),
        "pasteboard":super::native_clipboard::privacy_status()
    }))
}
