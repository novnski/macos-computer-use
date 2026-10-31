//! Passive runtime API presence. This never invokes private APIs, captures, reads pasteboard
//! contents, requests permission, or loads a framework solely to make a probe succeed.
#[cfg(target_os = "macos")]
#[path = "capabilities_macos.rs"]
mod runtime;

pub(crate) fn report() -> Result<serde_json::Value, crate::EngineError> {
    #[cfg(target_os = "macos")]
    {
        Ok(runtime::report().clone())
    }
    #[cfg(not(target_os = "macos"))]
    {
        Err(crate::EngineError::UnsupportedPlatform)
    }
}
