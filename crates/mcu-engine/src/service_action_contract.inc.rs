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
        let observation_id = wire
            .get("observationId")
            .and_then(serde_json::Value::as_str);
        let stored = observation_id.and_then(|id| self.observation_store().get(id).ok());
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
        if let Some(expectation) = expectation {
            data["expectation"] = self.finish_contract_expectation(
                &expectation,
                &app,
                surfaces.as_deref().unwrap_or_default(),
                prepared_wait,
                intervention.as_ref(),
                control,
            );
        }
        if let Some(before) = before.as_ref() {
            let after = data
                .get("elements")
                .cloned()
                .and_then(|value| serde_json::from_value::<Vec<ObservedElement>>(value).ok());
            data["effect"] = contract_full_effect(before, after.as_deref(), &data);
        } else if let Some(effect) = data.get_mut("effect") {
            let changed = effect["kind"] == "changed";
            effect["kind"] = serde_json::json!(if changed {
                "changed"
            } else {
                "no_visible_change"
            });
            effect["summary"] = serde_json::json!(if changed {
                "The accessibility state changed."
            } else {
                "No visible accessibility change was observed."
            });
        } else {
            data["effect"] = serde_json::json!({"kind":"unknown","summary":"The action was dispatched; a complete effect read was unavailable."});
        }
        if let Some(lease) = data.get("foregroundLease").cloned() {
            data["lease"] = serde_json::json!({"mode":"lease","activated":lease["activated"],"idleThresholdMs":options.options.lease_idle_ms.unwrap_or(2_000),"idleTimeoutMs":options.options.lease_timeout_ms.unwrap_or(15_000),"idleWaitMs":lease_wait_ms,"restored":{"app":if lease["restored"]==true {"restored"} else {"unconfirmed"},"keyWindow":if lease["keyWindowRestored"]==true {"restored"} else {"unconfirmed"},"space":if lease["spaceRestored"]==true {"restored"} else if lease.get("spaceRestored").is_none() {"unavailable"} else {"unconfirmed"}},"detail":lease});
        }
        if options.options.include_screenshot {
            // Use the owning perception transaction for stable tree/pixel pairing, returned-image
            // budgets, retained zoom geometry and capture lifecycle ownership.
            data["requiresObservation"] = serde_json::json!(true);
            if let Some(object) = data.as_object_mut() {
                object.remove("observationId");
                object.remove("expiresInMs");
            }
            let paired = self.guarded_perceive(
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
                },
                control,
            );
            match paired {
                Ok(pair) => {
                    let observation = pair.observation;
                    data["observationId"] = serde_json::json!(observation.observation_id);
                    data["expiresInMs"] = serde_json::json!(observation.expires_in_ms);
                    data["elements"] = serde_json::json!(observation.elements);
                    data["truncated"] = serde_json::json!(observation.truncated);
                    data["intervention"] = serde_json::json!(observation.intervention);
                    data["requiresObservation"] = serde_json::json!(false);
                    if let Some(shot) = pair.screenshot {
                        let encoded = base64::engine::general_purpose::STANDARD.encode(&shot.data);
                        let width = shot.pixel_width;
                        let height = shot.pixel_height;
                        let frame = shot.bounds;
                        let mut image = serde_json::to_value(shot)
                            .map_err(|error| EngineError::AccessibilityRead(error.to_string()))?;
                        image["data"] = serde_json::json!(encoded);
                        image["width"] = serde_json::json!(width);
                        image["height"] = serde_json::json!(height);
                        image["frame"] = serde_json::json!(frame);
                        data["screenshot"] = image;
                    }
                }
                Err(error) => {
                    data["screenshotError"] =
                        serde_json::json!({"code":error.code(),"message":error.to_string()})
                }
            }
        }
        if let Some(summary) = options.options.summary {
            data["summary"] = serde_json::json!(summary);
        }
        Ok(data)
    }
}

fn contract_full_effect(
    before: &Observation,
    after: Option<&[ObservedElement]>,
    data: &serde_json::Value,
) -> serde_json::Value {
    let Some(after) = after.filter(|_| {
        !before.truncated
            && !before.truncated_by_time
            && data["truncated"] != true
            && data.get("postReadError").is_none()
    }) else {
        return serde_json::json!({"kind":"unknown","summary":"A complete window diff was unavailable.","scope":"full"});
    };
    // Internal fingerprints are omitted from serialized ActionResult elements. Normalize the
    // baseline to the same public representation before comparing state.
    let mut before_elements = before.elements.clone();
    for element in &mut before_elements {
        element.identity_hash = 0;
        element.value_fingerprint = None;
    }
    let effect = classify_effect(
        &before_elements,
        after,
        data["effect"]["settleMs"].as_u64().unwrap_or(0),
        data["effect"]["settled"].as_bool().unwrap_or(false),
    );
    let prior = before_elements
        .iter()
        .map(|element| (&element.id, element))
        .collect::<HashMap<_, _>>();
    let current = after
        .iter()
        .map(|element| (&element.id, element))
        .collect::<HashMap<_, _>>();
    let changes = prior.iter().filter_map(|(id,element)| match current.get(id) {
        None => Some(serde_json::json!({"elementId":id,"change":"removed","role":element.role})),
        Some(other) if *element != *other => Some(serde_json::json!({"elementId":id,"change":"changed","role":other.role})),
        _ => None,
    }).chain(current.iter().filter(|(id,_)|!prior.contains_key(*id)).map(|(id,element)|serde_json::json!({"elementId":id,"change":"added","role":element.role}))).take(64).collect::<Vec<_>>();
    serde_json::json!({"kind":if effect.changed_elements>0 {"changed"} else {"no_visible_change"},"summary":format!("{} accessibility elements changed.",effect.changed_elements),"scope":"full","changedElements":effect.changed_elements,"changes":changes,"settleMs":effect.settle_ms,"settled":effect.settled})
}
