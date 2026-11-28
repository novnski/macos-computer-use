impl LocalEngine {
    #[allow(clippy::too_many_arguments)]
    fn observed_rich_paste(
        &self,
        stored: StoredObservation,
        observation_id: &str,
        element_id: &str,
        text: &str,
        format: PasteFormat,
        delivery: KeyDelivery,
        control: &RequestControl,
    ) -> Result<ActionResult, EngineError> {
        #[cfg(not(target_os = "macos"))]
        {
            let _ = (
                stored,
                observation_id,
                element_id,
                text,
                format,
                delivery,
                control,
            );
            Err(EngineError::UnsupportedPlatform)
        }
        #[cfg(target_os = "macos")]
        {
            if text.len() > 1024 * 1024 {
                return Err(EngineError::InvalidInput("paste text exceeds 1 MiB".into()));
            }
            if !matches!(delivery, KeyDelivery::ForegroundLease)
                && app_activation::frontmost_pid() != Some(stored.app.pid)
            {
                return Err(EngineError::ActionUnsupported(
                    "rich_paste_requires_foreground".into(),
                ));
            }
            self.foreground_policy
                .authorize("formatted paste in front")?;
            let items = native::prepare_rich_paste(&stored, element_id, text, format)?;
            let provided_types = items
                .iter()
                .flat_map(|item| item.entries.iter())
                .filter_map(|entry| crate::native_clipboard::pasteboard_type(&entry.mime_type).ok())
                .collect::<Vec<_>>();
            let _focus = self.focus_guard.begin(control.session_id(), &stored.app);
            let lease = if matches!(delivery, KeyDelivery::ForegroundLease) {
                Some(foreground::ForegroundLease::begin(
                    self.foreground_policy.clone(),
                    self.focus_guard.clone(),
                    &stored.app,
                    Duration::from_secs(6),
                    "formatted paste lease",
                )?)
            } else {
                None
            };
            self.consume_observation(&stored, observation_id, control)?;
            let mut clipboard = pasteboard_lease::PasteboardLease::begin(items, control)?;
            let checkpoint = || {
                control.check_after_dispatch()?;
                self.require_operator(control, &stored.app)?;
                self.foreground_policy
                    .authorize("formatted paste in front")?;
                if app_activation::frontmost_pid() != Some(stored.app.pid) {
                    return Err(EngineError::ForegroundChanged);
                }
                if let Some(lease) = lease.as_ref() {
                    lease.checkpoint()?;
                }
                self.interventions.validate(&stored.intervention)
            };
            checkpoint()?;
            clipboard.check_active()?;
            let result = native::press_key_for_target(
                &stored,
                "cmd+v",
                0,
                KeyDelivery::ForegroundLease,
                Some(element_id),
                || Ok(()),
                checkpoint,
            )
            .map_err(|error| EngineError::SystemOutcomeUnknown(error.code().into()))?;
            let mut result =
                self.settled_action_successor(&stored, result, control, lease.as_ref())?;
            // Verified means the focused control changed from the observed look and then stayed
            // unchanged for PASTE_QUIET before the deadline, as in the legacy worker. A control
            // still changing at the deadline is unsettled, never verified. The shortcut was sent,
            // so every refusal from here is an unknown outcome: observe, never replay.
            const PASTE_QUIET: Duration = Duration::from_millis(400);
            let mut changed = result
                .effect
                .as_ref()
                .is_some_and(|effect| matches!(effect.kind, ActionEffectKind::Changed));
            let before = stored.elements.iter().find(|row| row.id == element_id);
            let mut last = None;
            let mut quiet_since = Instant::now();
            let mut settled = false;
            let deadline = Instant::now() + Duration::from_secs(5);
            while Instant::now() < deadline {
                checkpoint()?;
                clipboard.check_active().map_err(|_| paste_refusal(
                    "paste_clipboard_lost",
                    "Another writer replaced the clipboard during the paste, or its owner ended; the new clipboard was kept",
                ))?;
                std::thread::sleep(Duration::from_millis(40));
                match native::rich_paste_focus_check(&stored, element_id) {
                    Ok(()) => {}
                    // A busy app may not answer the bounded focus read (a delayed paste blocks
                    // its main thread). That sample is unsettled, never verification; focus that
                    // moved elsewhere still ends the paste as an unknown outcome.
                    Err(EngineError::NoFocusedElement) => {
                        last = None;
                        quiet_since = Instant::now();
                        continue;
                    }
                    Err(error) => {
                        return Err(EngineError::SystemOutcomeUnknown(error.code().into()));
                    }
                }
                let mut options = stored.options.clone();
                options.request_web_accessibility = false;
                let observation = self.guarded_observe(options, control)?;
                let after = observation.elements.iter().find(|row| row.id == element_id);
                let sample = after.map(|row| {
                    (row.value_fingerprint, row.selected_text_range, row.value.clone())
                });
                changed |= after.zip(before).is_some_and(|(after, before)| {
                    after.value_fingerprint != before.value_fingerprint
                        || after.selected_text_range != before.selected_text_range
                        || after.value != before.value
                });
                self.observation_store().retire(&observation.observation_id);
                if sample != last {
                    last = sample;
                    quiet_since = Instant::now();
                } else if changed && quiet_since.elapsed() >= PASTE_QUIET {
                    settled = true;
                    break;
                }
            }
            let restoration = clipboard.finish();
            if restoration == "preserved_new_owner" {
                return Err(paste_refusal(
                    "paste_clipboard_lost",
                    "Another writer replaced the clipboard during the paste; the new clipboard was kept",
                ));
            }
            if !changed {
                return Err(paste_refusal(
                    "paste_not_confirmed",
                    "The paste shortcut was sent but the focused control did not change within 5 seconds; the clipboard was restored",
                ));
            }
            if !settled {
                return Err(paste_refusal(
                    "paste_ui_not_settled",
                    "The paste shortcut was sent but the focused control was still changing after 5 seconds; the clipboard was restored",
                ));
            }
            let verified = restoration == "restored";
            result.paste = Some(PasteResult {
                format,
                verified,
                clipboard_restoration: restoration,
                provided_types,
            });
            // A rich import can continue after the key dispatch. Readback is evidence, never
            // another authority: preserve uncertainty and require a fresh explicit observation.
            if let Some(id) = result.observation_id.take() {
                self.observation_store().retire(&id);
            }
            result.elements = None;
            result.expires_in_ms = None;
            result.requires_observation = true;
            if let Some(lease) = lease {
                result.foreground_lease = Some(lease.finish());
            }
            Ok(result)
        }
    }
}

/// A dispatched paste whose effect or clipboard ownership could not be confirmed.
#[cfg(target_os = "macos")]
fn paste_refusal(code: &str, message: &str) -> EngineError {
    EngineError::Remote {
        code: code.into(),
        message: format!("{message}. The paste may or may not have landed: observe first and do not replay it."),
        outcome: Outcome::Unknown,
    }
}
