fn finish_engine_span(
    mut span: mcu_telemetry::Span,
    telemetry: &Telemetry,
    trace: &TraceContext,
    result: &Result<EngineResponse, EngineError>,
) {
    match result {
        Ok(EngineResponse::Health(_) | EngineResponse::Diagnostic(_)) => {
            span.finish(Outcome::Success, None)
        }
        Ok(
            EngineResponse::Feedback(_)
            | EngineResponse::RequestPermissions(_)
            | EngineResponse::ActivityControl(_)
            | EngineResponse::Consent(_),
        ) => span.finish(Outcome::Success, None),
        Ok(EngineResponse::KeepAwake(_)) => span.finish(Outcome::Success, None),
        Ok(
            EngineResponse::Lifecycle(_)
            | EngineResponse::SessionConnected
            | EngineResponse::ObservationPublished
            | EngineResponse::ObservationAbandoned
            | EngineResponse::SystemAuthorityRevoked
            | EngineResponse::SessionResource(_),
        ) => span.finish(Outcome::Success, None),
        Ok(EngineResponse::FocusGuard(_)) => span.finish(Outcome::Success, None),
        Ok(EngineResponse::NativeBatch(batch) | EngineResponse::SavedWorkflow(batch)) => span.finish(
            if batch["status"] == "unconfirmed"
                || batch["status"] == "uncertain"
                || batch["outcome"] == "unknown"
                || batch["error"]["outcome"] == "unknown"
            {
                Outcome::Unknown
            } else {
                Outcome::Success
            },
            None,
        ),
        Ok(
            EngineResponse::Teach(_)
            | EngineResponse::TeachControl(_)
            | EngineResponse::DemonstrationControl(_),
        ) => span.finish(Outcome::Success, None),
        Ok(
            EngineResponse::SecondaryAction(result)
            | EngineResponse::ScrollTo(result)
            | EngineResponse::ContextMenu(result),
        ) => finish_action_span(span, telemetry, trace, result),
        Ok(EngineResponse::ActionContract(value)) => span.finish(
            if value["outcome"] == "unknown" { Outcome::Unknown } else { Outcome::Success },
            if value["outcome"] == "unknown" { Some(SafeLabel::from_static("action_unconfirmed")) } else { None },
        ),
        Ok(
            EngineResponse::PlacementStatus(_)
            | EngineResponse::StartApp(_)
            | EngineResponse::QuitApp(_),
        ) => span.finish(Outcome::Success, None),
        Ok(
            EngineResponse::DesktopRead(_)
            | EngineResponse::DesktopAction(_)
            | EngineResponse::AgentDesk(_),
        ) => span.finish(Outcome::Success, None),
        Ok(EngineResponse::Clipboard(_)) => span.finish(Outcome::Success, None),
        Ok(EngineResponse::CompatibilityWait(result)) => span.finish(
            if result.matched {
                Outcome::Success
            } else {
                Outcome::Timeout
            },
            None,
        ),
        Ok(EngineResponse::Structured(_)) => span.finish(Outcome::Success, None),
        Ok(EngineResponse::BrowserClipboard { .. }) => span.finish(Outcome::Success, None),
        Ok(EngineResponse::Activity(_) | EngineResponse::BrowserActivity) => {
            span.finish(Outcome::Success, None)
        }
        Ok(EngineResponse::Snapshot(snapshot)) => {
            span.count("applications", snapshot.applications.running.len() as u64);
            span.finish(Outcome::Success, None);
        }
        Ok(EngineResponse::Applications(applications)) => {
            span.count("applications", applications.running.len() as u64);
            span.finish(Outcome::Success, None);
        }
        Ok(EngineResponse::ApplicationInventory(inventory)) => {
            span.count("applications", inventory.entries.len() as u64);
            span.finish(Outcome::Success, None);
        }
        Ok(EngineResponse::ApplicationRows(rows)) => {
            span.count("applications", rows.len() as u64);
            span.finish(Outcome::Success, None);
        }
        Ok(
            EngineResponse::Permissions(_)
            | EngineResponse::CaptureProbe(_)
            | EngineResponse::WorkerPermissions(_),
        ) => span.finish(Outcome::Success, None),
        Ok(EngineResponse::BrowserPolicy(policy)) => {
            span.count("siteRules", policy.blocked_sites.len() as u64);
            span.finish(Outcome::Success, None);
        }
        Ok(EngineResponse::MenuList(listing)) => finish_menu_listing_span(span, listing),
        Ok(EngineResponse::SystemRead(snapshot)) => {
            span.count("windows", snapshot.windows.len() as u64);
            span.count("displays", snapshot.displays.len() as u64);
            span.finish(Outcome::Success, None);
        }
        Ok(EngineResponse::SystemAction(result)) => {
            span.count("confirmed", u64::from(result.confirmed));
            span.finish(
                if result.confirmed {
                    Outcome::Success
                } else {
                    Outcome::Unknown
                },
                None,
            );
        }
        Ok(
            EngineResponse::OperatorStatus(_)
            | EngineResponse::TurnEnded(_)
            | EngineResponse::ForegroundAuthorization(_),
        ) => {
            span.finish(Outcome::Success, None);
        }
        Ok(
            EngineResponse::CaptureArtifact(_)
            | EngineResponse::Recording(_)
            | EngineResponse::Recordings(_)
            | EngineResponse::SessionDisconnected,
        ) => span.finish(Outcome::Success, None),
        Ok(EngineResponse::Observe(observation)) => {
            span.count("elements", observation.elements.len() as u64);
            if let Some(scan) = observation.blocker_scan {
                span.count("blockerWindowRows", scan.window_rows as u64);
                span.count("blockerEligibleRows", scan.eligible_rows as u64);
                span.count("protectedProcesses", scan.protected_processes as u64);
                span.count("foreignProcesses", scan.foreign_processes as u64);
                span.count("foreignModalBlockers", scan.foreign_modal_blockers as u64);
                span.count("settingsProcesses", scan.settings_processes as u64);
                span.count("settingsSheets", scan.settings_sheets as u64);
                span.count(
                    "settingsFilePanelsSkipped",
                    scan.settings_file_panels_skipped as u64,
                );
                span.count("blockerTimedOutReads", u64::from(scan.timed_out_reads));
                span.count("blockers", scan.blockers as u64);
            }
            span.finish(Outcome::Success, None);
        }
        Ok(EngineResponse::Blockers(snapshot)) => {
            let blockers = snapshot
                .observation
                .as_ref()
                .map_or(snapshot.blockers.len(), |value| value.native_blockers.len());
            span.count("blockers", blockers as u64);
            span.finish(Outcome::Success, None);
        }
        Ok(EngineResponse::Wait(result)) => {
            span.count("checks", u64::from(result.checks));
            span.finish(
                if result.met {
                    Outcome::Success
                } else {
                    Outcome::Timeout
                },
                None,
            );
        }
        Ok(EngineResponse::Batch(result) | EngineResponse::Workflow(result)) => {
            span.count("steps", result.steps.len() as u64);
            span.finish(
                match result.status {
                    SequenceStatus::Completed => Outcome::Success,
                    SequenceStatus::Uncertain => Outcome::Unknown,
                    SequenceStatus::Cancelled => Outcome::Cancelled,
                    SequenceStatus::TimedOut => Outcome::Timeout,
                    SequenceStatus::Diverged | SequenceStatus::Interrupted => Outcome::Refused,
                },
                None,
            );
        }
        Ok(EngineResponse::Perception(value)) => {
            span.count(
                "ocrLines",
                value.ocr.as_ref().map_or(0, |ocr| ocr.lines.len()) as u64,
            );
            span.finish(Outcome::Success, None);
        }
        Ok(EngineResponse::Image(value)) => {
            span.count("imageBytes", value.data.len() as u64);
            span.finish(Outcome::Success, None);
        }
        Ok(EngineResponse::Capture(capture)) => {
            span.count("pngBytes", capture.png.len() as u64);
            span.count(
                "pixels",
                u64::from(capture.pixel_width) * u64::from(capture.pixel_height),
            );
            span.finish(Outcome::Success, None);
        }
        Ok(EngineResponse::CaptureDisplay(capture)) => {
            span.count("pngBytes", capture.png.len() as u64);
            span.count(
                "pixels",
                u64::from(capture.pixel_width) * u64::from(capture.pixel_height),
            );
            span.count("windows", capture.windows.len() as u64);
            span.finish(Outcome::Success, None);
        }
        Ok(
            EngineResponse::CompatibilityAction(result)
            | EngineResponse::ObservationMenu(result)
            | EngineResponse::Press(result)
            | EngineResponse::PressKey(result)
            | EngineResponse::MenuInvoke(result)
            | EngineResponse::Click(result)
            | EngineResponse::MovePointer(result)
            | EngineResponse::Scroll(result)
            | EngineResponse::Drag(result)
            | EngineResponse::AxAction(result)
            | EngineResponse::SetValue(result)
            | EngineResponse::SelectText(result)
            | EngineResponse::InsertText(result)
            | EngineResponse::TypeText(result),
        ) => finish_action_span(span, telemetry, trace, result),
        Err(EngineError::ProtectedTarget(_) | EngineError::WorkerTarget) => span.finish(
            Outcome::Refused,
            Some(SafeLabel::from_static("protected_target_refused")),
        ),
        Err(EngineError::UserBlocked) => span.finish(
            Outcome::Refused,
            Some(SafeLabel::from_static("user_blocked_refused")),
        ),
        Err(
            EngineError::ActionBusy
            | EngineError::ActionLockUnavailable(_)
            | EngineError::InvalidStep(_)
            | EngineError::StaleObservation
            | EngineError::ElementNotObserved
            | EngineError::ElementChanged
            | EngineError::ElementIdentityUnavailable
            | EngineError::ElementDisabled
            | EngineError::ActionUnsupported(_)
            | EngineError::ActionPreparation(_)
            | EngineError::InvalidInput(_)
            | EngineError::InvalidExpectation(_)
            | EngineError::SecureField
            | EngineError::ValueTargetUnsupported
            | EngineError::WouldReplaceContent
            | EngineError::ReplaceUnsupported
            | EngineError::TextRouteUnavailable
            | EngineError::TextKeysRequireForeground
            | EngineError::UnsupportedTextCharacter
            | EngineError::InvalidTextRange
            | EngineError::TextNotFound
            | EngineError::AmbiguousText
            | EngineError::NoFocusedElement
            | EngineError::UnsupportedKey(_)
            | EngineError::MenuBarUnavailable
            | EngineError::MenuShortcutNotFound(_)
            | EngineError::MenuItemDisabled(_)
            | EngineError::MenuSearchIncomplete
            | EngineError::MenuChanged
            | EngineError::MenuItemNotFound
            | EngineError::AmbiguousMenuItem
            | EngineError::MenuItemNotCommand
            | EngineError::MenuItemProtected
            | EngineError::PointerFrameUnavailable
            | EngineError::PointerWindowUnavailable
            | EngineError::PointerOutsideWindow
            | EngineError::WindowRoutingUnavailable
            | EngineError::SkyLightUnavailable
            | EngineError::PointerPositionUnavailable
            | EngineError::InterventionMonitorUnavailable
            | EngineError::SubstitutionGuardFailed
            | EngineError::SubstitutionGuardTimeout
            | EngineError::SubstitutionJournalFailed
            | EngineError::UserInteractionActive(_)
            | EngineError::UserInterventionRequiresObservation
            | EngineError::OperatorPaused
            | EngineError::AppStoppedByUser
            | EngineError::ForegroundBlocked(_)
            | EngineError::ForegroundActivationFailed,
        ) => span.finish(
            Outcome::Refused,
            Some(SafeLabel::from_static("native_action_refused")),
        ),
        Err(
            EngineError::AccessibilityActionOutcomeUnknown(_)
            | EngineError::TypeTextOutcomeUnknown
            | EngineError::SubstitutionRestoreUnconfirmed,
        ) => span.finish(
            Outcome::Unknown,
            Some(SafeLabel::from_static("native_action_outcome_unknown")),
        ),
        Err(
            EngineError::InputInterrupted
            | EngineError::AppTerminatedDuringInput
            | EngineError::PhysicalInputInterrupted(_)
            | EngineError::PointerWarpFailed(_)
            | EngineError::ForegroundPointerPreparation(_)
            | EngineError::ForegroundChanged
            | EngineError::ForegroundLeaseInterrupted(_),
        ) => span.finish(
            Outcome::Unknown,
            Some(SafeLabel::from_static("physical_input_outcome_unknown")),
        ),
        Err(EngineError::CancelledBeforeDispatch) => span.finish(
            Outcome::Cancelled,
            Some(SafeLabel::from_static("engine_request_cancelled")),
        ),
        Err(EngineError::TimeoutBeforeDispatch) => span.finish(
            Outcome::Timeout,
            Some(SafeLabel::from_static("engine_request_timeout")),
        ),
        Err(
            EngineError::SuccessorInterrupted(_)
            | EngineError::CancelledAfterDispatch
            | EngineError::TimeoutAfterDispatch,
        ) => span.finish(
            Outcome::Unknown,
            Some(SafeLabel::from_static("dispatched_action_outcome_unknown")),
        ),
        Err(EngineError::EventCreation) => span.finish(
            Outcome::Error,
            Some(SafeLabel::from_static("native_event_creation_failed")),
        ),
        Err(error) => span.finish(
            error.outcome(),
            Some(SafeLabel::from_static("native_engine_failed")),
        ),
    }
}
