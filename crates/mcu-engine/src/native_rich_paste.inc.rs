pub(super) fn rich_paste_focus_check(
    state: &StoredObservation,
    element_id: &str,
) -> Result<(), EngineError> {
    let expected = state
        .elements
        .iter()
        .find(|row| row.id == element_id)
        .ok_or(EngineError::ElementNotObserved)?;
    if expected.secure {
        return Err(EngineError::SecureField);
    }
    let root = AXUIElement::application(state.app.pid);
    root.set_messaging_timeout(0.3)
        .map_err(|_| EngineError::NoFocusedElement)?;
    let focused = root
        .attribute(&AXAttribute::<CFType>::new(&CFString::from_static_string(
            "AXFocusedUIElement",
        )))
        .ok()
        .and_then(|value| value.downcast::<AXUIElement>())
        .ok_or(EngineError::NoFocusedElement)?;
    if stable_element_id(state.app.pid, &focused) != element_id {
        return Err(EngineError::ElementChanged);
    }
    let role = focused.role().ok().map(|role| role.to_string());
    let subrole = focused.subrole().ok().map(|role| role.to_string());
    if role != expected.role
        || subrole != expected.subrole
        || subrole.as_deref() == Some("AXSecureTextField")
    {
        return Err(EngineError::ElementChanged);
    }
    Ok(())
}

pub(super) fn prepare_rich_paste(
    state: &StoredObservation,
    element_id: &str,
    text: &str,
    format: super::PasteFormat,
) -> Result<Vec<super::ClipboardItem>, EngineError> {
    use base64::Engine as _;
    use objc2::AnyThread;
    use objc2_app_kit::NSAttributedStringAppKitDocumentFormats;
    use objc2_foundation::{
        NSAttributedString, NSAttributedStringMarkdownInterpretedSyntax,
        NSAttributedStringMarkdownParsingOptions, NSData, NSDictionary, NSRange,
    };
    rich_paste_focus_check(state, element_id)?;
    let target = validated_target(state, element_id)?;
    if target.observed.focused != Some(true) {
        return Err(EngineError::NoFocusedElement);
    }
    let entry =
        |mime_type: &str, text: Option<String>, base64: Option<String>| super::ClipboardEntry {
            mime_type: mime_type.into(),
            text,
            base64,
        };
    let mut entries = vec![entry("text/plain", Some(text.into()), None)];
    if matches!(format, super::PasteFormat::Html) {
        entries.push(entry("text/html", Some(text.into()), None));
    } else {
        let options = NSAttributedStringMarkdownParsingOptions::new();
        options.setInterpretedSyntax(
            NSAttributedStringMarkdownInterpretedSyntax::InlineOnlyPreservingWhitespace,
        );
        let attributed = NSAttributedString::initWithMarkdown_options_baseURL_error(
            NSAttributedString::alloc(),
            &NSData::with_bytes(text.as_bytes()),
            Some(&options),
            None,
        )
        .map_err(|_| EngineError::InvalidInput("markdown_parse_failed".into()))?;
        let attributes = NSDictionary::new();
        let bytes = unsafe {
            attributed
                .RTFFromRange_documentAttributes(NSRange::new(0, attributed.length()), &attributes)
        }
        .ok_or_else(|| EngineError::InvalidInput("markdown_rtf_failed".into()))?;
        entries[0].text = Some(attributed.string().to_string());
        entries.push(entry(
            "application/x-macos-computer-use-uti-7075626c69632e727466",
            None,
            Some(base64::engine::general_purpose::STANDARD.encode(bytes.to_vec())),
        ));
    }
    Ok(vec![super::ClipboardItem { entries }])
}
