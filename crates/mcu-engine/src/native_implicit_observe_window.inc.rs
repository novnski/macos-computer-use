    const IMPLICIT_WINDOW_UNMATCHED: &str = "AX window did not match an owned window";

    // AppKit documents that NSRunningApplication keeps a varying property until the next turn of
    // the main run loop, and an engine host runs none, so it can stay stale either way. The app
    // answers AXHidden live. A read that fails proves nothing; AppKit answers instead, and the
    // Accessibility reads that follow report an unresponsive app.
    fn implicit_observe_ax_hidden(pid: i32) -> Option<bool> {
        let root = AXUIElement::application(pid);
        let mut budget =
            NativeAxReadBudget::successor(Instant::now() + Duration::from_millis(100));
        budget.per_read = Duration::from_millis(100);
        let attribute = AXAttribute::<CFType>::new(&CFString::new("AXHidden"));
        budget
            .read(&root, || root.attribute(&attribute))
            .and_then(|value| value.downcast::<CFBoolean>())
            .map(bool::from)
    }

    // Only implicit observe-with-image requests use this readiness check. A hidden app waits
    // even if its window is minimized; explicit/direct and other-Space capture stay eligible.
    fn implicit_observe_hidden(pid: i32, started: u64) -> Result<bool, EngineError> {
        if input_process_started(pid)? != started {
            return Err(EngineError::ElementChanged);
        }
        let app = NSRunningApplication::runningApplicationWithProcessIdentifier(pid)
            .ok_or(EngineError::ApplicationNotFound)?;
        if app.isTerminated() {
            return Err(EngineError::ApplicationNotFound);
        }
        Ok(implicit_observe_ax_hidden(pid).unwrap_or_else(|| app.isHidden()))
    }

    pub(super) fn implicit_observe_require_identity(
        pid: i32,
        started: u64,
        control: &RequestControl,
    ) -> Result<(), EngineError> {
        control.check_before_dispatch()?;
        let _ = implicit_observe_hidden(pid, started)?;
        let app = resolve_target(&AppTarget::Pid { pid })?;
        if let Some(reason) = capture_exclusion_reason(&app) {
            return Err(EngineError::CaptureExcluded(reason));
        }
        Ok(())
    }

    pub(super) fn implicit_observe_require_visible(
        pid: i32,
        started: u64,
        control: &RequestControl,
    ) -> Result<(), EngineError> {
        control.check_before_dispatch()?;
        if implicit_observe_hidden(pid, started)? {
            return Err(super::perception::error(
                "observation_changed",
                "The app was hidden during the paired capture; observe again",
            ));
        }
        Ok(())
    }

    fn implicit_observe_optional_window(
        root: &AXUIElement,
        budget: &mut NativeAxReadBudget,
        read: impl FnMut() -> Result<AXUIElement, accessibility::Error>,
    ) -> Result<Option<AXUIElement>, EngineError> {
        match budget.read_result(root, read) {
            Some(Ok(window)) => Ok(Some(window)),
            Some(Err(error)) if is_absent_ax_attribute(&error) => Ok(None),
            Some(Err(_)) => Err(EngineError::AccessibilityRead(
                "implicit window selection failed".into(),
            )),
            None => Err(EngineError::CaptureTimeout),
        }
    }

    fn implicit_observe_has_window(
        pid: i32,
        deadline: Instant,
        control: &RequestControl,
    ) -> Result<bool, EngineError> {
        control.check_before_dispatch()?;
        let root = AXUIElement::application(pid);
        let mut budget = NativeAxReadBudget::successor(deadline);
        budget.per_read = Duration::from_millis(200);
        let mut selected = implicit_observe_optional_window(&root, &mut budget, || {
            root.focused_window()
        })?;
        if selected.is_none() {
            selected = implicit_observe_optional_window(&root, &mut budget, || {
                root.main_window()
            })?;
        }
        if selected.is_none() {
            selected = match budget.read_result(&root, || root.windows()) {
                Some(Ok(windows)) if windows.is_empty() => None,
                Some(Ok(windows)) if windows.len() == 1 => {
                    Some(windows.get(0).expect("one window").clone())
                }
                Some(Ok(_)) => {
                    return Err(super::perception::error(
                        "window_required",
                        "Choose one of the app's windows before capturing",
                    ));
                }
                Some(Err(accessibility::Error::Ax(code))) if code == kAXErrorNoValue => None,
                Some(Err(_)) => {
                    return Err(EngineError::AccessibilityRead(
                        "implicit window inventory unavailable".into(),
                    ));
                }
                None => return Err(EngineError::CaptureTimeout),
            };
        }
        let Some(window) = selected else {
            return Ok(false);
        };
        // Capture takes a sheet's owner, so judge the same window here.
        let window = capture_sheet_owner(window, pid, &mut budget, control)?;
        let frame = frame_budgeted(&window, &mut budget).ok_or_else(|| {
            if Instant::now() >= deadline && budget.timed_out() == 0 {
                EngineError::CaptureTimeout
            } else {
                EngineError::CapturePrivacyIncomplete("window geometry unreadable".into())
            }
        })?;
        control.check_before_dispatch()?;
        let candidates = capture_candidates(pid).map_err(|_| {
            EngineError::CapturePrivacyIncomplete("window inventory unavailable".into())
        })?;
        if candidates.is_empty() {
            return Ok(false);
        }
        let mut matches = candidates
            .iter()
            .filter(|(_, bounds)| capture_frame_matches(frame, *bounds))
            .count();
        if matches == 0 {
            matches = candidates
                .iter()
                .filter(|(_, bounds)| capture_dimensions_match(frame, *bounds))
                .count();
        }
        match matches {
            0 => Err(EngineError::CapturePrivacyIncomplete(
                IMPLICIT_WINDOW_UNMATCHED.into(),
            )),
            1 => Ok(true),
            _ => Err(super::perception::error(
                "window_required",
                "The app's window could not be matched uniquely",
            )),
        }
    }

    pub(super) fn await_implicit_observe_window(
        app: &RunningApplication,
        control: &RequestControl,
    ) -> Result<(u64, bool), EngineError> {
        let started = input_process_started(app.pid)?;
        let wait_deadline = Instant::now() + Duration::from_secs(3);
        let deadline = control.deadline.map_or(wait_deadline, |value| value.min(wait_deadline));
        let may_finish_on_recent_absence = control.deadline.is_none_or(|value| value > wait_deadline);
        let mut last_absent_at: Option<Instant> = None;
        loop {
            control.check_before_dispatch()?;
            if let Some(reason) = capture_exclusion_reason(app) {
                return Err(EngineError::CaptureExcluded(reason));
            }
            if !implicit_observe_hidden(app.pid, started)? {
                // End slightly before the local wait cap only after a successful, recent
                // no-window read. Never convert an AX timeout into proof of absence.
                if may_finish_on_recent_absence
                    && wait_deadline.saturating_duration_since(Instant::now()) <= Duration::from_millis(150)
                    && last_absent_at.is_some_and(|at| at.elapsed() <= Duration::from_millis(100))
                {
                    return Ok((started, false));
                }
                if Instant::now() >= deadline {
                    control.check_before_dispatch()?;
                    return Err(EngineError::CaptureTimeout);
                }
                match implicit_observe_has_window(app.pid, deadline, control) {
                    Ok(true) => {
                        control.check_before_dispatch()?;
                        if !implicit_observe_hidden(app.pid, started)? {
                            return Ok((started, true));
                        }
                    }
                    Ok(false) => {
                        control.check_before_dispatch()?;
                        last_absent_at = Some(Instant::now());
                        if Instant::now() >= wait_deadline {
                            return Ok((started, false));
                        }
                    }
                    // macOS 27 publishes a new window's CoreGraphics row after its AX frame. Keep
                    // waiting within the cap; a mismatch that outlasts it still refuses.
                    Err(EngineError::CapturePrivacyIncomplete(reason))
                        if reason == IMPLICIT_WINDOW_UNMATCHED
                            && Instant::now() < wait_deadline =>
                    {
                        control.check_before_dispatch()?;
                        last_absent_at = None;
                    }
                    Err(error) => {
                        control.check_before_dispatch()?;
                        return Err(error);
                    }
                }
            } else {
                last_absent_at = None;
                if Instant::now() >= wait_deadline {
                    control.check_before_dispatch()?;
                    return Ok((started, false));
                }
            }
            if Instant::now() >= deadline {
                control.check_before_dispatch()?;
                return Err(EngineError::CaptureTimeout);
            }
            std::thread::sleep(
                deadline
                    .saturating_duration_since(Instant::now())
                    .min(Duration::from_millis(25)),
            );
        }
    }
