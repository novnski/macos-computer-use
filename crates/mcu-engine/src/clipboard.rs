use crate::{EngineError, LocalEngine, RequestControl};
impl LocalEngine {
    pub(crate) fn browser_clipboard(
        &self,
        pid: i32,
        text: Option<String>,
        authority: &str,
        control: &RequestControl,
    ) -> Result<Option<String>, EngineError> {
        let socket = std::env::var_os("MACOS_COMPUTER_USE_ENGINE_SOCKET")
            .map(std::path::PathBuf::from)
            .unwrap_or_else(crate::default_engine_socket);
        if crate::engine_socket_identity(&socket).ok().as_deref() != Some(authority) {
            return Err(EngineError::InvalidInput(
                "browser engine pairing changed; reconnect and observe".into(),
            ));
        }
        self.browser_policy(pid, control)?;
        if text.as_ref().is_some_and(|value| value.len() > 64 * 1024) {
            return Err(EngineError::InvalidInput(
                "clipboard text exceeds 64 KiB".into(),
            ));
        }
        control.check_before_dispatch()?;
        #[cfg(target_os = "macos")]
        {
            use objc2_app_kit::{NSPasteboard, NSPasteboardAccessBehavior};
            use objc2_foundation::NSString;
            let clipboard = NSPasteboard::generalPasteboard();
            let kind = NSString::from_str("public.utf8-plain-text");
            if let Some(text) = text {
                clipboard.clearContents();
                if !clipboard.setString_forType(&NSString::from_str(&text), &kind) {
                    return Err(EngineError::SystemOutcomeUnknown(
                        "clipboard_write_failed".into(),
                    ));
                }
                if clipboard
                    .stringForType(&kind)
                    .is_none_or(|actual| actual.to_string() != text)
                {
                    return Err(EngineError::SystemOutcomeUnknown(
                        "clipboard_readback_changed".into(),
                    ));
                }
                control
                    .check_before_dispatch()
                    .map_err(|error| EngineError::SystemOutcomeUnknown(error.code().into()))?;
                Ok(None)
            } else {
                let has_access_behavior: bool = unsafe {
                    objc2::msg_send![&*clipboard,respondsToSelector:objc2::sel!(accessBehavior)]
                };
                if has_access_behavior
                    && clipboard.accessBehavior() == NSPasteboardAccessBehavior::AlwaysDeny
                {
                    return Err(EngineError::ActionUnsupported("clipboard_access_denied: Paste from Other Apps is denied in System Settings".into()));
                }
                let value = clipboard
                    .stringForType(&kind)
                    .map(|value| value.to_string())
                    .unwrap_or_default();
                if value.len() > 64 * 1024 {
                    return Err(EngineError::InvalidInput(
                        "clipboard text exceeds 64 KiB".into(),
                    ));
                }
                control.check_before_dispatch()?;
                Ok(Some(value))
            }
        }
        #[cfg(not(target_os = "macos"))]
        {
            let _ = text;
            Err(EngineError::UnsupportedPlatform)
        }
    }
}
