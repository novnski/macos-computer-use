    static CAPTURE_FIRST_CONFIRMATION_WATCH: OnceLock<()> = OnceLock::new();
    static CAPTURE_CONFIRMATION_SHOWING: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
    static CAPTURE_CONFIRMATION_READ: Mutex<()> = Mutex::new(());

    // macOS 15 may return a valid image while its delayed first-capture confirmation remains
    // visible. SCK success therefore never means "user accepted". Read only protected static
    // text naming this process; no button is read as authority and no action is performed.
    fn capture_confirmation_on_screen() -> bool {
        let Ok(_guard) = CAPTURE_CONFIRMATION_READ.try_lock() else {
            return CAPTURE_CONFIRMATION_SHOWING.load(std::sync::atomic::Ordering::Acquire);
        };
        let deadline = Instant::now() + Duration::from_millis(500);
        let mut budget = NativeAxReadBudget::successor(deadline);
        budget.per_read = Duration::from_millis(100);
        let process_name = NSProcessInfo::processInfo().processName().to_string().to_lowercase();
        for candidate in NSWorkspace::sharedWorkspace().runningApplications().iter() {
            if budget.exhausted() { return false; }
            let Some(app) = application(&candidate) else { continue; };
            let Some(bundle) = app.bundle_id.as_deref() else { continue; };
            if !PROTECTED_BUNDLES.iter().any(|(id, _)| *id == bundle) { continue; }
            let root = AXUIElement::application(app.pid);
            let Some(windows) = budget.read(&root, || root.windows()) else { continue; };
            for window in windows.iter() {
                let summary = foreign_summary(&window, &mut budget);
                if summary.texts.iter().any(|text| {
                    let text = text.to_lowercase();
                    text.contains("macos computer use") || (!process_name.is_empty() && text.contains(&process_name))
                }) { return true; }
            }
        }
        false
    }

    fn capture_require_confirmation_answer() -> Result<(), EngineError> {
        // A fresh read lets an answered dialog clear the prior observation. An unreadable UI
        // never establishes consent; the subsequent SCK call still decides its own result.
        let showing = capture_confirmation_on_screen();
        CAPTURE_CONFIRMATION_SHOWING.store(showing, std::sync::atomic::Ordering::Release);
        if showing { Err(EngineError::ScreenRecordingConsentRequired) } else { Ok(()) }
    }

    fn capture_watch_first_confirmation() {
        CAPTURE_FIRST_CONFIRMATION_WATCH.get_or_init(|| {
            let _ = std::thread::Builder::new().name("mcu-capture-confirmation".into()).spawn(|| {
                let started = Instant::now();
                for delay in [1, 3, 6] {
                    std::thread::sleep((started + Duration::from_secs(delay)).saturating_duration_since(Instant::now()));
                    CAPTURE_CONFIRMATION_SHOWING.store(capture_confirmation_on_screen(), std::sync::atomic::Ordering::Release);
                }
                // Match the existing bounded first checks; continue only while the prompt was
                // actually seen. No image or protected text is retained by the observer.
                while CAPTURE_CONFIRMATION_SHOWING.load(std::sync::atomic::Ordering::Acquire) {
                    std::thread::sleep(Duration::from_secs(2));
                    CAPTURE_CONFIRMATION_SHOWING.store(capture_confirmation_on_screen(), std::sync::atomic::Ordering::Release);
                }
            });
        });
    }
