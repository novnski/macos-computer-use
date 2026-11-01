struct PreparedContractWait {
    options: CompatibilityWaitOptions,
    seed: CompatibilityWaitSeed,
}

impl LocalEngine {
    fn prepare_contract_wait(
        &self,
        expectation: Option<&contract_expectation::Expectation>,
        stored: Option<&StoredObservation>,
        control: &RequestControl,
    ) -> Result<Option<PreparedContractWait>, EngineError> {
        let Some(expectation) = expectation
            .filter(|expectation| expectation.wait.is_some() || expectation.window.is_some())
        else {
            return Ok(None);
        };
        let stored = stored.ok_or(EngineError::StaleObservation)?;
        let condition = if let Some(window) = &expectation.window {
            serde_json::json!({"kind":"window","event":"created","type":window.kind.as_deref().unwrap_or("any"),"title":window.title,"exact":window.exact.or(expectation.exact).unwrap_or(true)})
        } else {
            expectation
                .wait
                .clone()
                .ok_or_else(|| EngineError::InvalidExpectation("missing wait condition".into()))?
        };
        let options: CompatibilityWaitOptions = serde_json::from_value(serde_json::json!({
            "target":{"kind":"pid","pid":stored.app.pid},
            "conditions":[condition],"mode":"any","observe":false,
            "timeoutMs":expectation.timeout_ms.ceil() as u64,"recheckMs":50,"limit":1_200,"depth":30,
        }))
        .map_err(|error| EngineError::InvalidExpectation(error.to_string()))?;
        let seed = self
            .prepare_compatibility_wait(&options, control)
            .map_err(|error| EngineError::InvalidExpectation(error.to_string()))?;
        Ok(Some(PreparedContractWait { options, seed }))
    }

    fn finish_contract_expectation(
        &self,
        expectation: &contract_expectation::Expectation,
        app: &RunningApplication,
        baseline: &[serde_json::Value],
        wait: Option<PreparedContractWait>,
        intervention: Option<&InterventionStatus>,
        control: &RequestControl,
    ) -> serde_json::Value {
        let started = Instant::now();
        if let Some(wait) = wait {
            return match self.finish_compatibility_wait(wait.options, wait.seed, control) {
                Ok(result) => {
                    serde_json::json!({"result":if result.matched {"met"} else if expectation.timeout_ms==0.0 {"unmet"} else {"timeout"},"timeoutMs":expectation.timeout_ms as u64,"elapsedMs":started.elapsed().as_millis() as u64,"detail":{"trigger":result.trigger,"conditions":result.conditions}})
                }
                Err(error) => serde_json::json!({"skipped":error.code()}),
            };
        }
        let deadline = started + Duration::from_secs_f64(expectation.timeout_ms / 1_000.0);
        loop {
            if let Err(error) = control
                .check_after_dispatch()
                .and_then(|()| self.require_operator(control, app))
                .and_then(|()| {
                    intervention.map_or(Ok(()), |intervention| {
                        self.interventions.validate(intervention)
                    })
                })
            {
                return serde_json::json!({"skipped":error.code()});
            }
            let evaluated = if let Some(id) = &expectation.element_id {
                native::contract_element(id, app.pid, expectation.value.is_some(), control).map(
                    |detail| {
                        let exists = detail["exists"] == true;
                        let exact = expectation.exact.unwrap_or(true);
                        let matches = |key: &str, expected: &str| {
                            detail[key].as_str().is_some_and(|actual| {
                                if exact {
                                    actual == expected
                                } else {
                                    actual.contains(expected)
                                }
                            })
                        };
                        let met = if expectation.state.as_deref() == Some("gone") {
                            !exists
                        } else {
                            exists
                                && expectation
                                    .value
                                    .as_deref()
                                    .is_none_or(|expected| matches("value", expected))
                                && expectation
                                    .title
                                    .as_deref()
                                    .is_none_or(|expected| matches("title", expected))
                        };
                        (met, detail)
                    },
                )
            } else if let Some(window) = &expectation.window {
                native::contract_surfaces(app.pid, control).map(|surfaces| {
                    let fresh = surfaces
                        .into_iter()
                        .filter(|surface| {
                            !baseline.iter().any(|prior| prior["id"] == surface["id"])
                        })
                        .collect::<Vec<_>>();
                    let exact = window.exact.or(expectation.exact).unwrap_or(true);
                    let met = fresh.iter().any(|surface| {
                        let role = surface["role"].as_str().unwrap_or_default();
                        let dialog = matches!(
                            surface["subrole"].as_str(),
                            Some("AXDialog" | "AXSystemDialog")
                        );
                        let kind = match window.kind.as_deref().unwrap_or("any") {
                            "sheet" => role == "AXSheet",
                            "dialog" => dialog,
                            "window" => role == "AXWindow" && !dialog,
                            _ => true,
                        };
                        kind && window.title.as_deref().is_none_or(|title| {
                            surface["title"].as_str().is_some_and(|actual| {
                                if exact {
                                    actual == title
                                } else {
                                    actual.contains(title)
                                }
                            })
                        })
                    });
                    (met, serde_json::json!({"newWindows":fresh}))
                })
            } else {
                return serde_json::json!({"skipped":"invalid_expectation"});
            };
            let (met, detail) = match evaluated {
                Ok(value) => value,
                Err(error) => (false, serde_json::json!({"problem":error.code()})),
            };
            if met || expectation.timeout_ms == 0.0 || Instant::now() >= deadline {
                return serde_json::json!({"result":if met {"met"} else if expectation.timeout_ms==0.0 {"unmet"} else {"timeout"},"timeoutMs":expectation.timeout_ms as u64,"elapsedMs":started.elapsed().as_millis() as u64,"detail":detail});
            }
            std::thread::sleep(
                deadline
                    .saturating_duration_since(Instant::now())
                    .min(Duration::from_millis(50)),
            );
        }
    }
}
