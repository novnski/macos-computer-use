// The same process: pid, bundle, executable and launch date. A display field (name, activation)
// can change while the process starts, so it is recorded but is not identity.
fn lifecycle_same_process(expected: &AppIdentity, current: &AppIdentity) -> bool {
    expected.app.pid == current.app.pid
        && expected.app.bundle_id == current.app.bundle_id
        && expected.executable == current.executable
        && expected.launched_at == current.launched_at
}

#[derive(Default)]
struct LifecycleStartProbe {
    polls_before_executable: u32,
    display_changes: Vec<&'static str>,
}

impl LifecycleStartProbe {
    fn note_display(&mut self, expected: &AppIdentity, current: &AppIdentity) {
        for (field, changed) in [
            ("name", expected.app.name != current.app.name),
            ("active", expected.app.active != current.app.active),
            (
                "activationPolicy",
                expected.app.activation_policy != current.app.activation_policy,
            ),
        ] {
            if changed && !self.display_changes.contains(&field) {
                self.display_changes.push(field);
            }
        }
    }

    // Codes and counts only, for the verified private VM.
    fn diagnostic(&self) -> Option<serde_json::Value> {
        crate::foreground::private_vm_diagnostics().then(|| {
            serde_json::json!({
                "pollsBeforeExecutable": self.polls_before_executable,
                "displayChanges": self.display_changes,
            })
        })
    }
}

pub(super) fn start_application(
    plan: &super::app_lifecycle::StartPlan,
    control: &RequestControl,
    checkpoint: impl Fn() -> Result<(), EngineError>,
    launched: impl Fn(&RunningApplication),
) -> Result<(RunningApplication, Option<serde_json::Value>), EngineError> {
    use std::process::{Command, Stdio};
    control.check_before_dispatch()?;
    if system_launch_identity(&plan.launch.path)? != plan.launch {
        return Err(EngineError::ElementChanged);
    }
    if let Some(running) = &plan.running {
        system_validated_handle(running)?;
    } else if system_running_bundle(&plan.launch.bundle_id).is_some() {
        return Err(EngineError::ElementChanged);
    }
    // Revalidate every document before submitting the single LaunchServices request.
    lifecycle_documents(
        if plan.documents.is_empty() {
            None
        } else {
            Some(&plan.documents)
        },
        &plan.launch,
    )?;
    checkpoint()?;
    let dispatched_at = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_err(|_| EngineError::ActionPreparation("launch clock unavailable".into()))?
        .as_secs_f64();
    let mut command = Command::new("/usr/bin/open");
    command.args(["-g", "-a", &plan.launch.path]);
    if !plan.documents.is_empty() {
        command.arg("--").args(&plan.documents);
    }
    command
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    let mut child = SystemLaunchChild(
        command
            .spawn()
            .map_err(|_| EngineError::SystemOutcomeUnknown("launch_dispatch_failed".into()))?,
    );
    let deadline = Instant::now() + Duration::from_secs(15);
    let mut enrolled: Option<AppIdentity> = None;
    let mut probe = LifecycleStartProbe::default();
    loop {
        control
            .check_after_dispatch()
            .and_then(|()| checkpoint())
            .map_err(|error| EngineError::SystemOutcomeUnknown(error.code().into()))?;
        let finished = match child.0.try_wait() {
            Ok(Some(status)) if status.success() => true,
            Ok(Some(_)) => {
                return Err(EngineError::SystemOutcomeUnknown(
                    "launch_services_failed".into(),
                ));
            }
            Ok(None) => false,
            Err(_) => {
                return Err(EngineError::SystemOutcomeUnknown(
                    "launch_status_unavailable".into(),
                ));
            }
        };
        let candidates = NSRunningApplication::runningApplicationsWithBundleIdentifier(
            &NSString::from_str(&plan.launch.bundle_id),
        )
        .iter()
        .filter_map(|native| application(&native).map(|app| (app, native)))
        .collect::<Vec<_>>();
        if candidates.len() > 1 {
            return Err(EngineError::SystemOutcomeUnknown(
                "launched_identity_ambiguous".into(),
            ));
        }
        if let Some((app, native)) = candidates.into_iter().next() {
            let identity = system_identity_from_handle(&native)
                .map_err(|error| EngineError::SystemOutcomeUnknown(error.code().into()))?;
            let executable_matches = identity.executable == plan.launch.executable;
            // launchd can publish a new PID before its trampoline execs the bundle's executable.
            // A process that has not finished launching is not enrolled or accepted until the
            // executable matches; the deadline below bounds that wait.
            let starting =
                plan.running.is_none() && enrolled.is_none() && !native.isFinishedLaunching();
            let changed = if !executable_matches && !starting {
                Some("executable")
            } else if plan
                .running
                .as_ref()
                .is_some_and(|expected| !lifecycle_same_process(expected, &identity))
            {
                Some("running_process")
            } else if plan.running.is_none() && identity.launched_at < dispatched_at {
                Some("launched_before_dispatch")
            } else if enrolled
                .as_ref()
                .is_some_and(|expected| !lifecycle_same_process(expected, &identity))
            {
                Some("enrolled_process")
            } else {
                None
            };
            if let Some(field) = changed {
                return Err(EngineError::SystemOutcomeUnknown(format!(
                    "launched_identity_changed:{field}"
                )));
            }
            if !executable_matches {
                probe.polls_before_executable += 1;
            } else {
                if let Some(expected) = &enrolled {
                    probe.note_display(expected, &identity);
                } else {
                    launched(&app);
                    enrolled = Some(identity.clone());
                }
                if finished && native.isFinishedLaunching() {
                    system_revalidate_handle(&identity, &native)
                        .map_err(|error| EngineError::SystemOutcomeUnknown(error.code().into()))?;
                    return Ok((app, probe.diagnostic()));
                }
            }
        } else if enrolled.is_some() {
            return Err(EngineError::SystemOutcomeUnknown(
                "launched_process_exited".into(),
            ));
        }
        if Instant::now() >= deadline {
            return Err(EngineError::SystemOutcomeUnknown(
                "launch_unconfirmed".into(),
            ));
        }
        std::thread::sleep(Duration::from_millis(25));
    }
}

pub(super) fn place_start_windows(
    app: &RunningApplication,
    display_id: u32,
    seen: &mut HashSet<u32>,
    control: &RequestControl,
    checkpoint: &impl Fn() -> Result<(), EngineError>,
    intervention: &InterventionStatus,
) -> Result<Vec<u32>, EngineError> {
    let mut moved = Vec::new();
    let identity = system_identity(app)?;
    let displays = system_displays()?;
    let display = displays
        .iter()
        .find(|display| display.display_id == display_id)
        .ok_or(EngineError::ElementChanged)?;
    let (windows, _, truncated) = system_windows(app.pid, control)?;
    if truncated {
        return Err(EngineError::ElementChanged);
    }
    for window in windows {
        let Some(id) = window.window_id.filter(|id| !seen.contains(id)) else {
            continue;
        };
        if !window.actionable || !window.movable {
            continue;
        }
        let x = display.bounds.x + ((display.bounds.width - window.bounds.width) / 2.0).max(0.0);
        let y = display.bounds.y
            + 32.0
            + ((display.bounds.height - window.bounds.height - 32.0) / 2.0).max(0.0);
        let authority = SystemAuthority {
            created: Instant::now(),
            session_id: control.session_id().to_string(),
            identity: Some(identity.clone()),
            launch: None,
            intervention: intervention.clone(),
            snapshot: SystemSnapshot {
                focus_guard_events: Vec::new(),
                observation_id: None,
                observed_at: String::new(),
                expires_in_ms: 0,
                app: Some(app.clone()),
                windows: vec![window.clone()],
                displays: displays.clone(),
                truncated: false,
                read_diagnostic: None,
                intervention: Some(intervention.clone()),
                unsupported: Vec::new(),
                content_policy: String::new(),
            },
        };
        let result = system_action(
            &authority,
            &SystemAction::Move {
                window_id: window.id,
                x,
                y,
            },
            control,
            |_dispatched| {
                checkpoint()?;
                // Record the handled window before possible delivery. Proven no-ops also stay
                // seen, so this placement watch never replays a completed placement.
                seen.insert(id);
                Ok(())
            },
            checkpoint,
            |_| {},
        )?;
        if !result.confirmed {
            return Err(EngineError::SystemOutcomeUnknown(
                "placement_unconfirmed".into(),
            ));
        }
        moved.push(id);
    }
    Ok(moved)
}
