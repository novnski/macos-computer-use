fn markdown_paste_text(
    text: &str,
) -> Result<objc2::rc::Retained<objc2_foundation::NSMutableAttributedString>, EngineError> {
    use objc2::AnyThread;
    use objc2_app_kit::{
        NSFont, NSFontAttributeName, NSFontDescriptorSymbolicTraits, NSFontWeightRegular,
        NSStrikethroughStyleAttributeName,
    };
    use objc2_foundation::{
        NSAttributedString, NSAttributedStringMarkdownInterpretedSyntax,
        NSAttributedStringMarkdownParsingOptions, NSData, NSInlinePresentationIntent,
        NSInlinePresentationIntentAttributeName, NSMutableAttributedString, NSNumber, NSRange,
    };
    let options = NSAttributedStringMarkdownParsingOptions::new();
    options.setInterpretedSyntax(
        NSAttributedStringMarkdownInterpretedSyntax::InlineOnlyPreservingWhitespace,
    );
    let parsed = NSAttributedString::initWithMarkdown_options_baseURL_error(
        NSAttributedString::alloc(),
        &NSData::with_bytes(text.as_bytes()),
        Some(&options),
        None,
    )
    .map_err(|_| EngineError::InvalidInput("markdown_parse_failed".into()))?;
    let result = NSMutableAttributedString::initWithAttributedString(
        NSMutableAttributedString::alloc(),
        &parsed,
    );
    let base = NSFont::systemFontOfSize(NSFont::systemFontSize());
    if parsed.length() > 0 {
        unsafe {
            result.addAttribute_value_range(
                NSFontAttributeName,
                &base,
                NSRange::new(0, parsed.length()),
            );
        }
    }
    let mut index = 0;
    while index < parsed.length() {
        let mut range = NSRange::new(index, 0);
        let intent = unsafe {
            parsed.attribute_atIndex_effectiveRange(
                NSInlinePresentationIntentAttributeName,
                index,
                &raw mut range,
            )
        }
        .and_then(|value| value.downcast::<NSNumber>().ok())
        .map(|value| NSInlinePresentationIntent::from_bits_truncate(value.unsignedIntegerValue()))
        .unwrap_or_else(NSInlinePresentationIntent::empty);
        if range.length == 0
            || range.location > index
            || range.location.saturating_add(range.length) > parsed.length()
        {
            return Err(EngineError::InvalidInput(
                "markdown_attribute_range_invalid".into(),
            ));
        }
        let mut font = if intent.contains(NSInlinePresentationIntent::Code) {
            NSFont::monospacedSystemFontOfSize_weight(base.pointSize(), unsafe {
                NSFontWeightRegular
            })
        } else {
            base.clone()
        };
        let mut traits = NSFontDescriptorSymbolicTraits::empty();
        if intent.contains(NSInlinePresentationIntent::StronglyEmphasized) {
            traits |= NSFontDescriptorSymbolicTraits::TraitBold;
        }
        if intent.contains(NSInlinePresentationIntent::Emphasized) {
            traits |= NSFontDescriptorSymbolicTraits::TraitItalic;
        }
        if !traits.is_empty() {
            font = NSFont::fontWithDescriptor_size(
                &font
                    .fontDescriptor()
                    .fontDescriptorWithSymbolicTraits(traits),
                font.pointSize(),
            )
            .unwrap_or(font);
        }
        unsafe {
            result.addAttribute_value_range(NSFontAttributeName, &font, range);
        }
        if intent.contains(NSInlinePresentationIntent::Strikethrough) {
            unsafe {
                result.addAttribute_value_range(
                    NSStrikethroughStyleAttributeName,
                    &NSNumber::new_i32(1),
                    range,
                );
            }
        }
        index = range.location + range.length;
    }
    Ok(result)
}
