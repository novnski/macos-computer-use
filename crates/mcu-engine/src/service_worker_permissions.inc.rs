impl LocalEngine {
    /// Operator UI reports only a completed, bounded fresh-process preflight. It never reports
    /// a grant merely because it opened Settings or requested permission.
    pub fn operator_note_screen_access_probe(&self, granted: bool) {
        self.capture_admission.note_fresh_grant(granted);
    }
    fn guarded_worker_permissions(
        &self,
        recheck_screen_capture: bool,
        control: &RequestControl,
    ) -> Result<serde_json::Value, EngineError> {
        control.check_before_dispatch()?;
        let mut permissions = native::permissions_with_confirmation();
        let probe = if recheck_screen_capture && permissions.screen_recording {
            Some(self.guarded_capture_probe(control)?)
        } else {
            None
        };
        if probe.is_some() {
            permissions = native::permissions_with_confirmation();
        }
        let usable = if let Some(probe) = &probe {
            Some(probe.usable)
        } else if !permissions.screen_recording || permissions.screen_capture.unresolved {
            Some(false)
        } else if matches!(
            permissions.screen_capture.last_capture,
            CaptureConsentOutcome::Succeeded
        ) {
            Some(true)
        } else {
            None
        };
        let pending = if permissions.screen_recording {
            Some(false)
        } else {
            self.capture_admission.fresh_grant()
        };
        let settings = self.operator_capture_privacy()?;
        let platform = native::snapshot()?.platform;
        let mut capabilities = capabilities::report()?;
        capabilities["platform"] = serde_json::to_value(platform)
            .map_err(|error| EngineError::Transport(error.to_string()))?;
        control.check_before_dispatch()?;
        // The live idle timer is left out, so repeated reads compare equal when nothing changed.
        let foreground = self.foreground_policy.status();
        // While a capture confirmation is unresolved the engine refuses idle shutdown (it never
        // defers an exit), so macOS keeps the asking process and the user's answer. The window is
        // the passive confirmation observer's bound after a capture.
        let consent_keep_alive = serde_json::json!({
            "pending": self.operator_capture_confirmation_pending(),
            "windowSeconds": 300,
            "exitDeferred": false,
        });
        let mut result = serde_json::json!({
            "automationPrompt":permissions.automation_prompt,
            "testMode":crate::private_engine_configuration()?.is_some(),
            "accessibility":permissions.accessibility,"screenRecording":permissions.screen_recording,
            "foregroundPolicy":{"mode":foreground.mode,"idleSeconds":foreground.idle_seconds,
                "persistent":foreground.persistent,"changeableBy":foreground.changeable_by},
            "simulation":if simulated_missing_grants(){Some("missing_grants_vm_only")}else{None},
            "passive":!recheck_screen_capture,"screenCapture":permissions.screen_capture,
            "screenRecordingUsable":usable,"screenRecordingUsableKnown":usable.is_some(),
            "screenRecordingPendingRestart":pending,"screenRecordingPendingRestartKnown":pending.is_some(),
            "captureProbe":probe,"capturePrivacy":{"apps":settings,"passwordManagersExcludedByDefault":true,"keychainExcludedByDefault":true},
            "capabilities":capabilities,"consentKeepAlive":consent_keep_alive,"bundlePath":bundle_path(),
            "approvalAuthority":"harness","harnessMode":"unknown","pid":std::process::id()
        });
        #[cfg(target_os = "macos")]
        {
            result["policyCache"] = native::policy_cache_status();
            result["screenAccess"] = native::screen_access_metadata(permissions);
        }
        #[cfg(target_os = "macos")]
        match native::input_runtime_status() {
            Ok(serde_json::Value::Object(input)) => {
                if let Some(result) = result.as_object_mut() {
                    result.extend(input);
                }
            }
            Ok(_) => {
                result["inputRuntimeError"] =
                    serde_json::json!({"code":"invalid_native_input_status"});
            }
            Err(error) => {
                result["inputRuntimeError"] = serde_json::json!({"code":error.code(),"message":"Native input status could not be read; unavailable fields were not inferred"});
            }
        }
        Ok(result)
    }
}

/// The application bundle this engine runs from, or null outside a bundle.
fn bundle_path() -> Option<String> {
    let exe = std::env::current_exe().ok()?.canonicalize().ok()?;
    let contents = exe
        .ancestors()
        .find(|path| path.file_name().is_some_and(|name| name == "Contents"))?;
    contents
        .parent()
        .filter(|bundle| bundle.extension().is_some_and(|extension| extension == "app"))
        .map(|bundle| bundle.to_string_lossy().into_owned())
}
