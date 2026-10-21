    fn type_key_post_event(
        event: PreparedTypeEvent,
        pid: i32,
        delivery: KeyDelivery,
        checkpoint: &mut impl FnMut() -> Result<(), EngineError>,
    ) -> Result<(), EngineError> {
        type_dispatched_checkpoint(pid, checkpoint)?;
        let mut release = KeyRelease::new(pid, delivery, vec![event.up]);
        post_key_event(&event.down, pid, delivery);
        // Keep the normal down/up pair adjacent: a blocking checkpoint here could make
        // Return, Tab or text repeat before key-up. Drop still releases on an abnormal exit.
        release.release();
        type_dispatched_checkpoint(pid, checkpoint)
    }

    fn type_key_expected(
        before: Option<&str>,
        selection: Option<TextRange>,
        text: &str,
    ) -> Option<(String, TextRange)> {
        let before = before?;
        let selection = selection?;
        let (start, end) = type_range_bytes(before, selection).ok()?;
        let mut expected = String::with_capacity(before.len().saturating_add(text.len()));
        expected.push_str(&before[..start]);
        expected.push_str(text);
        expected.push_str(&before[end..]);
        let caret = selection.location.checked_add(text.encode_utf16().count())?;
        Some((expected, TextRange { location: caret, length: 0 }))
    }
