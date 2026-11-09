include!("service_entrypoints.inc.rs");
include!("service_stale_guidance.inc.rs");

impl EngineService for LocalEngine {
    fn settle_session_cleanup(&self, session: &str, timeout: std::time::Duration) -> bool {
        self.wait_session_quiescent(session, timeout)
    }

    fn decorate_public_error(
        &self,
        observation_id: Option<&str>,
        control: &RequestControl,
        error: EngineError,
    ) -> EngineError {
        self.decorate_stale_observation(observation_id, control, error)
    }

    fn handle_controlled(
        &self,
        request: EngineRequest,
        trace: TraceContext,
        control: RequestControl,
    ) -> Result<EngineResponse, EngineError> {
        if let EngineRequest::Lifecycle(request) = request {
            return self
                .handle_lifecycle(request, &control)
                .map(EngineResponse::Lifecycle);
        }
        if matches!(&request, EngineRequest::Health) {
            return Ok(EngineResponse::Health(self.worker_health()));
        }
        if let EngineRequest::CaptureArtifact(operation) = &request {
            return self.handle_capture_artifact(operation.clone(), &control).map(EngineResponse::CaptureArtifact);
        }
        let active = self.health.begin(health_method(&request), &control);
        let _request_scope = health::RequestScope::enter(active);
        let control = match &request {
            EngineRequest::ActionContract(options) => control.with_input_wait(
                Duration::from_millis(options.options.wait_for_input_ms.unwrap_or(0)),
            ),
            _ => control,
        };
        let notify_engine = self.clone();
        let control = control.with_cleanup_listener(Arc::new(move |session| {
            notify_engine.session_cleanup_changed(session)
        }));
        let session_only = matches!(
            &request,
            EngineRequest::SessionConnected | EngineRequest::SessionDisconnected
        ) || matches!(&request,EngineRequest::SessionResource(request) if !matches!(request,SessionResourceRequest::Reserve{..}));
        // Order launch reservations with owner admission. No policy, input lock or native
        // work runs while this registry lock is held.
        let mut launch_slots = is_native_mutation(&request).then(|| {
            self.launch_waits
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
        });
        let _capture_request = self
            .capture_admission
            .enter_controlled(&control, session_only)?;
        let launch_wait = launch_slots.as_deref_mut().and_then(|slots| {
            if control.check_before_dispatch().is_err() {
                return None;
            }
            if matches!(&request, EngineRequest::StartApp(_)) {
                Self::reserve_launch_wait(slots, control.session_id())
            } else {
                slots.remove(control.session_id());
                None
            }
        });
        drop(launch_slots);
        if matches!(&request, EngineRequest::SessionDisconnected) {
            self.presentation.stop(Some(control.session_id()), None);
        }
        if let EngineRequest::TurnEnded { session_id } = &request {
            self.presentation.stop(Some(session_id), None);
        }
        control.check_before_dispatch()?;
        #[cfg(target_os = "macos")]
        let _policy = native::policy_scope(
            &control,
            !is_native_mutation(&request),
            policy_request_consumer(&request),
            matches!(
                &request,
                EngineRequest::SessionDisconnected | EngineRequest::TurnEnded { .. }
            ),
        )?;
        self.perception_lifecycle(&request, &control);
        let activity = self.presentation_begin(&request, &control);
        let operation = engine_operation(&request);
        let recording_candidate = self.workflow_prepare(&request, &control);
        let mut span = self
            .telemetry
            .span(SafeLabel::from_static(operation), trace.clone());
        let mut result = control.check_before_dispatch().and_then(|()| {
            self.validate_element_only_request(&request, &control)?;
            // Human idle acquisition does not own the cross-process native input lock.
            // The primitive repeats idle/policy/identity immediately before native delivery.
            let resolved_request = self.resolve_contract_foreground_auto(request.clone(), &control)?;
            let lease_wait = self.preflight_contract_lease(&resolved_request, &control)?;
            let _lease_wait = action_contract::LeaseWaitScope::enter(lease_wait);
            let _action_lock = if is_native_mutation(&request)
                && !matches!(
                    &request,
                    EngineRequest::Diagnostic(_)
                        | EngineRequest::Structured(_)
                        | EngineRequest::DesktopAction(_)
                        | EngineRequest::AgentDesk(_)
                ) {
                let started = Instant::now();
                let acquired = action_lock::ActionLock::acquire_controlled(&control)
                    .map_err(|error| self.paused_outranks_busy(error));
                span.count(
                    "inputWaitMs",
                    started.elapsed().as_millis().min(u128::from(u64::MAX)) as u64,
                );
                Some(acquired?)
            } else {
                None
            };
            self.presentation_acting(activity.as_deref());
            self.dispatch_request(resolved_request, &control, launch_wait)
        });
        if let Ok(response) = &mut result {
            self.annotate_focus_result(response, &control);
        }
        self.note_completed_native_read(&result, &control);
        finish_engine_span(span, &self.telemetry, &trace, &result);
        self.presentation_finish(activity.as_deref(), &result);
        self.workflow_finished(recording_candidate, &request, &result, &control);
        result
    }
}
