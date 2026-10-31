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
                && focus::frontmost_pid() != Some(stored.app.pid)
            {
                return Err(EngineError::ActionUnsupported(
                    "rich_paste_requires_foreground".into(),
                ));
            }
            self.foreground_policy
                .authorize("formatted paste in front")?;
            let items = native::prepare_rich_paste(&stored, element_id, text, format)?;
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
                if focus::frontmost_pid() != Some(stored.app.pid) {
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
            let mut verified = result
                .effect
                .as_ref()
                .is_some_and(|effect| matches!(effect.kind, ActionEffectKind::Changed));
            let deadline = Instant::now() + Duration::from_secs(5);
            while !verified && Instant::now() < deadline {
                checkpoint()?;
                clipboard.check_active()?;
                std::thread::sleep(Duration::from_millis(40));
                native::rich_paste_focus_check(&stored, element_id)
                    .map_err(|error| EngineError::SystemOutcomeUnknown(error.code().into()))?;
                let mut options = stored.options.clone();
                options.request_web_accessibility = false;
                let observation = self.guarded_observe(options, control)?;
                let before = stored.elements.iter().find(|row| row.id == element_id);
                verified = observation
                    .elements
                    .iter()
                    .find(|row| row.id == element_id)
                    .zip(before)
                    .is_some_and(|(after, before)| {
                        after.value_fingerprint != before.value_fingerprint
                            || after.selected_text_range != before.selected_text_range
                            || after.value != before.value
                    });
                self.observation_store().retire(&observation.observation_id);
            }
            let restoration = clipboard.finish();
            if !matches!(restoration.as_str(), "restored" | "preserved_new_owner") {
                verified = false;
            }
            result.paste = Some(PasteResult {
                format,
                verified,
                clipboard_restoration: restoration,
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
