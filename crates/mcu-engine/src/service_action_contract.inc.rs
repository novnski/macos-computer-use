include!("service_contract_authority.inc.rs");
include!("service_action_present_priority.inc.rs");
include!("service_contract_effect.inc.rs");
impl LocalEngine {
    fn action_contract(
        &self,
        options: ActionContractOptions,
        control: &RequestControl,
    ) -> Result<serde_json::Value, EngineError> {
        use base64::Engine as _;
        options.options.validate()?;
        if matches!(*options.request, EngineRequest::ActionContract(_))
            || !is_native_mutation(&options.request)
        {
            return Err(EngineError::InvalidInput(
                "action_contract requires one native input request".into(),
            ));
        }
        let wire = serde_json::to_value(&options.request)
            .map_err(|error| EngineError::InvalidInput(error.to_string()))?;
        if (options.options.lease_idle_ms.is_some() || options.options.lease_timeout_ms.is_some())
            && wire["delivery"] != "foreground_lease"
            && wire["operation"]["delivery"] != "foreground_lease"
        {
            return Err(EngineError::InvalidInput(
                "lease overrides require foreground lease delivery".into(),
            ));
        }
        if !matches!(
            wire["method"].as_str(),
            Some(
                "press"
                    | "press_key"
                    | "menu_invoke"
                    | "observation_menu"
                    | "click"
                    | "move_pointer"
                    | "scroll"
                    | "drag"
                    | "ax_action"
                    | "secondary_action"
                    | "set_value"
                    | "select_text"
                    | "insert_text"
                    | "type_text"
                    | "compatibility_action"
                    | "context_menu"
                    | "precise_scroll"
                    | "scroll_to"
                    | "system_action"
            )
        ) {
            return Err(EngineError::InvalidInput(
                "action_contract requires one ordinary input action".into(),
            ));
        }
        let stored = self.contract_observation(options.request.as_ref(), control)?;
        // Capture original launch identity before dispatch. It is only required for a late
        // action's optional paired image; non-late behavior is unchanged if unavailable.
        let late_capture_identity = if options.options.include_screenshot {
            stored.as_ref().and_then(|stored| native::late_app_identity(&stored.app).ok())
        } else {
            None
        };
        if options.options.require_frontmost {
            let app = stored.as_ref().ok_or_else(|| {
                EngineError::InvalidInput("requireFrontmost requires an observation".into())
            })?;
            if focus::frontmost_pid() != Some(app.app.pid) {
                return Err(EngineError::Remote {code:"app_not_frontmost".into(),message:"Foreground batch delivery requires the observed app already in front; nothing was sent.".into(),outcome:Outcome::Refused});
            }
        }
        let expectation = options
            .options
            .expect
            .clone()
            .map(|raw| {
                let stored = stored.as_ref().ok_or_else(|| {
                    EngineError::InvalidInput(
                        "invalid_expectation: action requires an observation".into(),
                    )
                })?;
                contract_expectation::Expectation::parse(raw, stored)
            })
            .transpose()?;
        let lease_delivery = wire["delivery"] == "foreground_lease"
            || wire["operation"]["delivery"] == "foreground_lease";
        let lease_wait_ms = if lease_delivery {
            if let Some(wait) = action_contract::acquired_lease_wait() {
                wait
            } else {
                self.await_contract_lease(
                    stored.as_ref().ok_or_else(|| {
                        EngineError::InvalidInput(
                            "foreground delivery requires an observation".into(),
                        )
                    })?,
                    &options.options,
                    control,
                )?
            }
        } else {
            0
        };
        let surfaces = if expectation
            .as_ref()
            .is_some_and(|expectation| expectation.window.is_some())
        {
            Some(native::contract_surfaces(
                stored
                    .as_ref()
                    .ok_or(EngineError::StaleObservation)?
                    .app
                    .pid,
                control,
            )?)
        } else {
            None
        };
        let before = if options.options.effect.is_some() {
            let stored = stored.as_ref().ok_or_else(|| {
                EngineError::InvalidInput("full effect requires an observation".into())
            })?;
            self.require_operator(control, &stored.app)?;
            Some(native::observe(
                &ObserveOptions::bounded(
                    AppTarget::Pid {
                        pid: stored.app.pid,
                    },
                    1_200,
                    30,
                )
                .passive_only(),
                Uuid::new_v4().to_string(),
                DEFAULT_OBSERVATION_TTL,
                Some(control),
            )?)
        } else {
            None
        };
        // Expectation wait baselines are prepared here, before the input is dispatched.
        let prepared_wait =
            self.prepare_contract_wait(expectation.as_ref(), stored.as_ref(), control)?;
        let _scope = action_contract::Scope::enter(
            options.options.clone(),
            control.clone(),
            stored
                .as_ref()
                .map(|stored| (self.interventions.clone(), stored.intervention.clone())),
        );
        let response = self.dispatch_request(*options.request, control)?;
        let mut capture_fence = self.capture_contract_fence(stored.as_ref(), &response);
        let response = serde_json::to_value(response)
            .map_err(|error| EngineError::AccessibilityRead(error.to_string()))?;
        let mut data = response.get("data").cloned().ok_or_else(|| {
            EngineError::InvalidInput("action_contract request did not return action data".into())
        })?;
        let app: RunningApplication =
            serde_json::from_value(data["app"].clone()).map_err(|_| {
                EngineError::InvalidInput("action_contract requires an input action result".into())
            })?;
        let intervention = data
            .get("intervention")
            .cloned()
            .and_then(|value| serde_json::from_value::<InterventionStatus>(value).ok());
        let is_late = data.get("lateAction").is_some_and(|late| late.is_object());
        if let Some(expectation) = expectation {
            if is_late {
                data["expectationSkipped"] = serde_json::json!("late_action_unconfirmed");
            } else {
                data["expectation"] = self.finish_contract_expectation(
                    &expectation,
                    &app,
                    surfaces.as_deref().unwrap_or_default(),
                    prepared_wait,
                    intervention.as_ref(),
                    control,
                );
            }
        }
        if is_late {
            data["effect"] = serde_json::json!({"kind":"unknown", "summary":"AXPress timed out; its effect is unconfirmed."});
        } else if before.is_some() || options.options.expect.is_some() {
            let after_public = data
                .get("elements")
                .cloned()
                .and_then(|value| serde_json::from_value::<Vec<ObservedElement>>(value).ok());
            // Capture-ID input deliberately grants no public successor. Full-effect requests may
            // still use one owner/intervention-checked passive post-read without publishing it.
            let mut after_private: Option<Vec<ObservedElement>> = None;
            let capture_only = stored.as_ref().is_some_and(|stored| stored.authority_kind == ObservationAuthorityKind::Capture);
            if let Some(source) = stored.as_ref().filter(|stored| stored.authority_kind == ObservationAuthorityKind::Capture)
                && data.get("postReadError").is_none()
            {
                let read = (|| -> Result<Observation, EngineError> {
                    self.successor_checkpoint(control, &app, &source.intervention, None)?;
                    let observation = native::observe(
                        &ObserveOptions::bounded(AppTarget::Pid { pid: app.pid }, 1_200, 30).passive_only(),
                        Uuid::new_v4().to_string(), DEFAULT_OBSERVATION_TTL, Some(control),
                    )?;
                    self.successor_checkpoint(control, &app, &source.intervention, None)?;
                    if observation.truncated || observation.truncated_by_time || observation.app_unresponsive.is_some() {
                        return Err(perception::error("successor_read_incomplete", "The full effect read was incomplete"));
                    }
                    Ok(observation)
                })();
                match read {
                    Ok(observation) => {
                        let mut elements = observation.elements;
                        // Match the public successor serialization used by the ordinary path.
                        for element in &mut elements {
                            element.identity_hash = 0;
                            element.value_fingerprint = None;
                        }
                        after_private = Some(elements);
                    }
                    Err(error) => data["postReadError"] = serde_json::json!(error.code()),
                }
            }
            let after = if capture_only {
                after_private.as_deref()
            } else {
                after_public.as_deref()
            };
            let (before_rows, before_complete) = if let Some(before) = before.as_ref() {
                (&before.elements[..], !before.truncated && !before.truncated_by_time && before.app_unresponsive.is_none())
            } else if let Some(source) = stored.as_ref() {
                (&source.elements[..], source.selector_tree_complete)
            } else {
                (&[][..], false)
            };
            data["effect"] = contract_full_effect(before_rows, before_complete, after, &data, &wire, stored.as_ref());
        } else {
            let after = data.get("elements").cloned()
                .and_then(|value| serde_json::from_value::<Vec<ObservedElement>>(value).ok());
            let original = data.get("effect").cloned();
            data["effect"] = contract_compact_effect(stored.as_ref(), after.as_deref(), original.as_ref(), &data, &wire);
        }
        if is_late {
            data["status"] = serde_json::json!("dispatched");
            data["outcome"] = serde_json::json!("unknown");
            data["replay"] = serde_json::json!(false);
            data["message"] = serde_json::json!("AXPress returned -25204; its effect is unconfirmed. Review the fresh observation if present, otherwise observe before deciding. Do not replay.");
        }
        if let Some(lease) = data.get("foregroundLease").cloned() {
            data["lease"] = serde_json::json!({"mode":"lease","activated":lease["activated"],"idleThresholdMs":options.options.lease_idle_ms.unwrap_or(2_000),"idleTimeoutMs":options.options.lease_timeout_ms.unwrap_or(15_000),"idleWaitMs":lease_wait_ms,"restored":{"app":if lease["restored"]==true {"restored"} else {"unconfirmed"},"keyWindow":if lease["keyWindowRestored"]==true {"restored"} else {"unconfirmed"},"space":if lease["spaceRestored"]==true {"restored"} else if lease.get("spaceRestored").is_none() {"unavailable"} else {"unconfirmed"}},"detail":lease});
        }
        contract_qt_route_hint(&app, stored.as_ref(), &wire, &mut data);
        if options.options.include_screenshot {
            if is_late {
                // A paired image supersedes the late successor. Retire the unpublished family
                // before capture so an early identity/privacy failure cannot leave hidden authority.
                if let Some(id) = data.get("observationId").and_then(|value| value.as_str()).map(str::to_owned) {
                    self.observation_store().retire(&id);
                }
                if let Some(object) = data.as_object_mut() {
                    for key in ["elements", "windows", "observedAt", "truncated"] {
                        object.remove(key);
                    }
                }
            }
            // Use the owning perception transaction for stable tree/pixel pairing, returned-image
            // budgets, retained zoom geometry and capture lifecycle ownership.
            data["requiresObservation"] = serde_json::json!(true);
            if data["dispatched"] == true && data.get("status").is_none() {
                data["status"] = serde_json::json!("dispatched");
            }
            if let Some(object) = data.as_object_mut() {
                object.remove("observationId");
                object.remove("expiresInMs");
            }
            let dispatched = data["dispatched"] == true;
            let checkpoint = || -> Result<(), EngineError> {
                if dispatched { control.check_after_dispatch()?; } else { control.check_before_dispatch()?; }
                self.require_operator(control, &app)?;
                let original = stored.as_ref().map(|stored| &stored.intervention);
                if original.is_none() && intervention.is_none() {
                    return Err(EngineError::InterventionMonitorUnavailable);
                }
                if let Some(original) = original {
                    self.interventions.validate(original)?;
                }
                if let Some(intervention) = intervention.as_ref() {
                    self.interventions.validate(intervention)?;
                }
                if is_late {
                    let expected = late_capture_identity.as_ref().ok_or(EngineError::ElementIdentityUnavailable)?;
                    native::validate_late_app_identity(expected)?;
                }
                Ok(())
            };
            #[cfg(target_os = "macos")]
            native::case35_capture_diagnostic_clear();
            let paired = checkpoint().and_then(|()| self.guarded_perceive(
                PerceptionOptions {
                    observe: ObserveOptions::bounded(
                        AppTarget::Pid { pid: app.pid },
                        stored.as_ref().map_or(120, |stored| stored.options.limit),
                        stored
                            .as_ref()
                            .map_or(12, |stored| stored.options.max_depth),
                    )
                    .passive_only(),
                    window_id: None,
                    image: ImageOptions::default(),
                    text: None,
                    marks: None,
                    include_screenshot: true,
                    capture_authority: false,
                    allow_missing_screenshot: false,
                },
                control,
            ));
            #[cfg(target_os = "macos")]
            let mut case35_diagnostic = native::case35_capture_diagnostic_take();
            match paired {
                Ok(pair) => {
                    let observation = pair.observation;
                    let paired_id = observation.observation_id.clone();
                    let mut created_capture_id: Option<String> = None;
                    let prepared = (|| -> Result<serde_json::Value, EngineError> {
                        let shot = pair.screenshot.ok_or_else(|| perception::error(
                            "capture_failed", "The paired capture returned no image"))?;
                        created_capture_id = Some(shot.capture_id.clone());
                        let encoded = base64::engine::general_purpose::STANDARD.encode(&shot.data);
                        let width = shot.pixel_width;
                        let height = shot.pixel_height;
                        let frame = shot.bounds;
                        let mut image = serde_json::to_value(&shot)
                            .map_err(|error| EngineError::AccessibilityRead(error.to_string()))?;
                        image["data"] = serde_json::json!(encoded);
                        image["width"] = serde_json::json!(width);
                        image["height"] = serde_json::json!(height);
                        image["frame"] = serde_json::json!(frame);
                        checkpoint()?;
                        self.validate_action_capture_pair(&paired_id, &shot, dispatched, control)?;
                        checkpoint()?;
                        Ok(image)
                    })();
                    match prepared {
                        Ok(image) => {
                            data["observationId"] = serde_json::json!(paired_id);
                            data["expiresInMs"] = serde_json::json!(observation.expires_in_ms);
                            data["elements"] = serde_json::json!(observation.elements);
                            data["windows"] = serde_json::json!(observation.windows);
                            data["observedAt"] = serde_json::json!(observation.observed_at);
                            data["truncated"] = serde_json::json!(observation.truncated);
                            data["intervention"] = serde_json::json!(observation.intervention);
                            data["requiresObservation"] = serde_json::json!(false);
                            data["screenshot"] = image;
                        }
                        Err(error) => {
                            self.discard_perception_publication(&paired_id, created_capture_id.as_deref(), control);
                            let mut failure = serde_json::json!({"code":error.code(),"message":error.to_string(),"replay":false});
                            #[cfg(target_os = "macos")]
                            if matches!(&error, EngineError::WindowNotFound)
                                && let Some(diagnostic) = native::case35_capture_diagnostic_finish(case35_diagnostic.take(), app.pid, app.bundle_id.as_deref(), control)
                            {
                                failure["case35CaptureDiagnostic"] = diagnostic;
                            }
                            data["screenshotError"] = failure.clone();
                            data["screenshot"] = serde_json::json!({"error":failure});
                        }
                    }
                }
                Err(error) => {
                    let mut failure = serde_json::json!({"code":error.code(),"message":error.to_string(),"replay":false});
                    #[cfg(target_os = "macos")]
                    if matches!(&error, EngineError::WindowNotFound)
                        && let Some(diagnostic) = native::case35_capture_diagnostic_finish(case35_diagnostic.take(), app.pid, app.bundle_id.as_deref(), control)
                    {
                        failure["case35CaptureDiagnostic"] = diagnostic;
                    }
                    data["screenshotError"] = failure.clone();
                    data["screenshot"] = serde_json::json!({"error":failure});
                }
            }
        }
        if let Some(ids) = action_new_element_ids(stored.as_ref(), &data) {
            data["__mcuNewElementIds"] = serde_json::json!(ids);
        }
        if let Some(summary) = options.options.summary {
            data["summary"] = serde_json::json!(summary);
        }
        if let Some(fence) = capture_fence.as_mut() { fence.record_effect(&data); }
        Ok(data)
    }
}
