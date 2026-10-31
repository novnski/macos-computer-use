use crate::{ClipboardOperation, ClipboardOptions, EngineError, LocalEngine, RequestControl};
impl LocalEngine {
    pub(crate) fn browser_clipboard(
        &self,
        pid: i32,
        text: Option<String>,
        authority: &str,
        control: &RequestControl,
    ) -> Result<Option<String>, EngineError> {
        let operation = match text {
            Some(text) => ClipboardOperation::WriteText { text },
            None => ClipboardOperation::ReadText,
        };
        let result = self.clipboard_request(
            ClipboardOptions {
                operation,
                browser_pid: Some(pid),
                authority: Some(authority.into()),
            },
            control,
        )?;
        Ok(result.text)
    }
}
