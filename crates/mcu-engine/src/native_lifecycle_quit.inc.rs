/// What a read of a dying process can return. Everything else, a user block or an unreadable
/// policy, ends the wait at once because it is not caused by the exit.
fn exit_can_disturb_identity_read(error: &EngineError) -> bool {
    matches!(
        error,
        EngineError::ApplicationNotFound
            | EngineError::ElementChanged
            | EngineError::ElementIdentityUnavailable
            | EngineError::ProtectedTarget(_)
    ) || error.code() == "policy_category_unavailable"
}

pub(super) fn quit_application(
    options: &super::QuitAppOptions,
    app: &RunningApplication,
    control: &RequestControl,
    checkpoint: impl Fn() -> Result<(), EngineError>,
    exit_checkpoint: impl Fn() -> Result<(), EngineError>,
) -> Result<serde_json::Value, EngineError> {
    let (current, native) = system_validated_handle(&system_identity(app)?)?;
    if super::app_activation::frontmost_pid() == Some(app.pid) {
        return Err(EngineError::Remote {
            code: "app_is_frontmost".into(),
            message: "The target app is in front; nothing was sent.".into(),
            outcome: mcu_protocol::Outcome::Refused,
        });
    }
    let identity = system_identity_from_handle(&native)?;
    let prepared = if options.force {
        None
    } else {
        match prepare_menu_key(app, "cmd+q", &checkpoint) {
            Ok(prepared) => Some(prepared),
            Err(
                EngineError::MenuShortcutNotFound(_)
                | EngineError::MenuBarUnavailable
                | EngineError::MenuItemDisabled(_),
            ) => None,
            Err(error) => return Err(error),
        }
    };
    control.check_before_dispatch()?;
    checkpoint()?;
    system_revalidate_handle(&identity, &native)?;
    if super::app_activation::frontmost_pid() == Some(app.pid) {
        return Err(EngineError::Remote {
            code: "app_is_frontmost".into(),
            message: "The target app moved to the front; nothing was sent.".into(),
            outcome: mcu_protocol::Outcome::Refused,
        });
    }
    let started = Instant::now();
    let mut dispatch_problem = None;
    let method = if options.force {
        if !native.forceTerminate() {
            return Err(EngineError::SystemOutcomeUnknown(
                "force_quit_refused".into(),
            ));
        }
        "force_terminate"
    } else if let Some(prepared) = prepared {
        if let Err(error) = press_prepared_menu_key(prepared, || {
            control.check_before_dispatch()?;
            checkpoint()
        }) {
            if error.outcome() != mcu_protocol::Outcome::Unknown {
                return Err(error);
            }
            dispatch_problem = Some(error.code().to_string());
        }
        "menu"
    } else {
        if !native.terminate() {
            return Err(EngineError::SystemOutcomeUnknown(
                "quit_request_refused".into(),
            ));
        }
        "terminate_request"
    };
    let deadline = started + Duration::from_millis(options.timeout_ms);
    // A process on its way out loses its LaunchServices metadata in no fixed order, so a read here
    // can fail or differ while the target exits. Such a read decides nothing: only the retained
    // handle or ESRCH proves exit, and a process still alive at the deadline stays unknown.
    let mut exit_identity_read = None;
    while !native.isTerminated() && !process_missing(app.pid) && Instant::now() < deadline {
        control
            .check_after_dispatch()
            .and_then(|()| exit_checkpoint())
            .map_err(|error| EngineError::SystemOutcomeUnknown(error.code().into()))?;
        if let Err(error) = system_revalidate_handle(&identity, &native) {
            if !exit_can_disturb_identity_read(&error) {
                return Err(EngineError::SystemOutcomeUnknown(error.code().into()));
            }
            exit_identity_read.get_or_insert_with(|| error.code().to_string());
        }
        std::thread::sleep(
            deadline
                .saturating_duration_since(Instant::now())
                .min(Duration::from_millis(25)),
        );
    }
    let terminated = native.isTerminated() || process_missing(app.pid);
    if !terminated && let Some(code) = exit_identity_read.take() {
        return Err(EngineError::SystemOutcomeUnknown(code));
    }
    let mut report = serde_json::json!({"status":if terminated {"terminated"} else {"quit_timeout"},"app":{"pid":app.pid,"name":current.name,"bundleId":current.bundle_id,"isRunning":!terminated,"isFrontmost":false},"forced":options.force,"method":method,"elapsedMs":started.elapsed().as_millis() as u64,"requiresObservation":true});
    if !terminated {
        // The quit request has already been attempted. A failed AX press is uncertain,
        // not proof that nothing was sent; neither timeout nor a blocker is replayable.
        report["outcome"] = serde_json::json!("unknown");
        report["dispatched"] = serde_json::json!(dispatch_problem.is_none().then_some(true));
        report["replay"] = serde_json::json!(false);
    }
    if let Some(problem) = dispatch_problem {
        report["dispatchProblem"] = serde_json::json!(problem);
    }
    if let Some(code) = exit_identity_read {
        report["exitIdentityRead"] = serde_json::json!(code);
    }
    if !terminated
        && let Ok(blockers) = blocker_snapshot(
            Some(app.clone()),
            120,
            16,
            uuid::Uuid::new_v4().to_string(),
            super::DEFAULT_OBSERVATION_TTL,
            Some(control),
        ) {
            let mut found = if let Some(mut observation) = blockers.observation {
                let mut found = super::app_blockers(&observation);
                found.append(&mut observation.native_blockers);
                found
            } else {
                blockers.blockers
            };
            // This report does not return observation authority for individual buttons.
            for blocker in &mut found {
                blocker.button_element_ids.clear();
                blocker.close_button_element_id = None;
            }
            if found.iter().any(|blocker| blocker.blocks_target) {
                report["status"] = serde_json::json!("quit_blocked");
            }
            report["blockers"] = serde_json::json!(found);
        }
    Ok(report)
}
