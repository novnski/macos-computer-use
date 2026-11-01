//! Only fixed Objective-C operations cross this boundary; exceptions never cross a Rust frame.
use crate::EngineError;

#[cfg(target_os = "macos")]
#[repr(C)]
struct NativeResult {
    applications: *mut std::ffi::c_void,
    frontmost: *mut std::ffi::c_void,
    raised: i32,
    name: [std::ffi::c_char; 128],
    reason: [std::ffi::c_char; 512],
}
#[cfg(target_os = "macos")]
unsafe extern "C" {
    fn mcu_exception_boundary(operation: i32) -> NativeResult;
}

#[cfg(target_os = "macos")]
fn call(operation: i32, method: &str) -> Result<NativeResult, EngineError> {
    // SAFETY: the fixed integer selects one bounded operation. No callback/Rust frame is inside
    // its Objective-C @try/@catch; returned object pointers follow the retained (+1) convention.
    let result = unsafe { mcu_exception_boundary(operation) };
    if result.raised != 0 {
        let name = unsafe { std::ffi::CStr::from_ptr(result.name.as_ptr()) }
            .to_string_lossy()
            .into_owned();
        let reason = unsafe { std::ffi::CStr::from_ptr(result.reason.as_ptr()) }
            .to_string_lossy()
            .into_owned();
        return Err(EngineError::Structured {
            code: "native_exception".into(),
            message: format!(
                "Internal Objective-C exception in {method}: {name}: {reason}. Observe before deciding what happened; do not replay."
            ),
            details: serde_json::json!({"exception":name,"reason":reason,"method":method,"outcome":"unknown"}),
        });
    }
    Ok(result)
}

#[cfg(target_os = "macos")]
type NativeApplications = (
    objc2::rc::Retained<objc2_foundation::NSArray<objc2_app_kit::NSRunningApplication>>,
    Option<objc2::rc::Retained<objc2_app_kit::NSRunningApplication>>,
);

#[cfg(target_os = "macos")]
pub(crate) fn applications() -> Result<NativeApplications, EngineError> {
    let result = call(1, "applications")?;
    let applications = unsafe { objc2::rc::Retained::from_raw(result.applications.cast()) };
    let frontmost = unsafe { objc2::rc::Retained::from_raw(result.frontmost.cast()) };
    let applications = applications
        .ok_or_else(|| EngineError::ApplicationDiscovery("AppKit returned no inventory".into()))?;
    Ok((applications, frontmost))
}

#[cfg(target_os = "macos")]
pub(crate) fn raise() -> Result<(), EngineError> {
    call(2, "e2e_raise").map(|_| ())
}
#[cfg(not(target_os = "macos"))]
pub(crate) fn raise() -> Result<(), EngineError> {
    Err(EngineError::UnsupportedPlatform)
}
