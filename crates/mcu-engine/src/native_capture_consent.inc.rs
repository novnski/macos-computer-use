static CAPTURE_FIRST_CONFIRMATION_WATCH: OnceLock<()> = OnceLock::new();
static CAPTURE_CONSENT: OnceLock<Mutex<CaptureConsentStatus>> = OnceLock::new();
static CAPTURE_CONFIRMATION_READ: Mutex<()> = Mutex::new(());
const CAPTURE_PENDING_KEY: &str = "RustCaptureConfirmationPending";

fn capture_consent() -> &'static Mutex<CaptureConsentStatus> {
    CAPTURE_CONSENT.get_or_init(|| {
        let (pending, available) = capture_pending_read();
        Mutex::new(CaptureConsentStatus {
            unresolved: pending,
            recovered_pending: pending,
            persistence_available: available,
            ..CaptureConsentStatus::default()
        })
    })
}

// Persist only an unresolved marker in the engine's existing settings domain. Restarting
// cannot turn a previously observed prompt into a grant. No prompt text or pixels are saved.
fn capture_pending_read() -> (bool, bool) {
    let domain = CFString::new(&settings_domain());
    let key = CFString::new(CAPTURE_PENDING_KEY);
    let available = unsafe {
        core_foundation_sys::preferences::CFPreferencesAppSynchronize(domain.as_concrete_TypeRef())
            != 0
    };
    let raw = unsafe {
        CFPreferencesCopyAppValue(key.as_concrete_TypeRef(), domain.as_concrete_TypeRef())
    };
    if raw.is_null() {
        return (false, available);
    }
    let value = unsafe { CFType::wrap_under_create_rule(raw) };
    // An invalid marker cannot silently discard unresolved history.
    (
        value
            .downcast::<CFBoolean>()
            .map(bool::from)
            .unwrap_or(true),
        available,
    )
}

fn capture_pending_write(pending: bool) -> bool {
    let domain = CFString::new(&settings_domain());
    let key = CFString::new(CAPTURE_PENDING_KEY);
    let value = CFBoolean::from(pending);
    unsafe {
        core_foundation_sys::preferences::CFPreferencesSetAppValue(
            key.as_concrete_TypeRef(),
            value.as_CFTypeRef(),
            domain.as_concrete_TypeRef(),
        );
        core_foundation_sys::preferences::CFPreferencesAppSynchronize(domain.as_concrete_TypeRef())
            != 0
    }
}

fn capture_consent_snapshot() -> CaptureConsentStatus {
    *capture_consent()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn capture_consent_status(accessibility: bool) -> CaptureConsentStatus {
    // A competing bounded probe is not negative evidence. Do not wait on its AX IPC or
    // replace a prior visible/unresolved observation with a guessed absence.
    let Ok(_read) = CAPTURE_CONFIRMATION_READ.try_lock() else {
        let mut snapshot = capture_consent_snapshot();
        snapshot.prompt = CapturePromptState::Indeterminate;
        return snapshot;
    };
    let prompt = if accessibility {
        capture_confirmation_probe()
    } else {
        CapturePromptState::Indeterminate
    };
    let mut state = capture_consent()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    state.prompt = prompt;
    let pending = match prompt {
        CapturePromptState::Visible => true,
        CapturePromptState::Absent => false,
        CapturePromptState::Indeterminate => state.unresolved,
    };
    if pending != state.unresolved {
        state.unresolved = pending;
        state.persistence_available = capture_pending_write(pending);
    }
    *state
}

fn capture_require_confirmation_status(status: CaptureConsentStatus) -> Result<(), EngineError> {
    if status.unresolved || status.prompt == CapturePromptState::Visible {
        Err(EngineError::ScreenRecordingConsentRequired)
    } else {
        Ok(())
    }
}

fn capture_require_confirmation_answer() -> Result<(), EngineError> {
    capture_require_confirmation_status(capture_consent_status(unsafe { AXIsProcessTrusted() }))
}

fn capture_require_confirmation_before_dispatch() -> Result<(), EngineError> {
    let status = capture_consent_snapshot();
    capture_require_confirmation_status(status)?;
    // A successful prior call ended with a fresh post-SCK probe before releasing its image.
    // Reuse only that terminal absence at the next admission. A prompt that appears later is
    // caught by the mandatory post-SCK probe and that new image is discarded. First/error
    // attempts still refresh synchronously; known unresolved evidence always refuses above.
    if matches!(status.last_capture, CaptureConsentOutcome::Succeeded) {
        Ok(())
    } else {
        capture_require_confirmation_answer()
    }
}

// Call for the native SCK outcome, even if a later privacy/encoding check discards the image.
// Neither success nor an absent prompt proves that the user selected Allow.
fn capture_record_consent_outcome<T>(result: &Result<T, EngineError>) {
    {
        let mut state = capture_consent()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        state.last_capture = match result {
            Ok(_) => CaptureConsentOutcome::Succeeded,
            Err(EngineError::ScreenRecordingConsentRequired) => {
                state.unresolved = true;
                state.persistence_available = capture_pending_write(true);
                CaptureConsentOutcome::Declined
            }
            Err(_) => CaptureConsentOutcome::Error,
        };
    }
    // A timeout/cancellation can follow native dispatch too: the system may still raise
    // its prompt. Watch passively after every attempted SCK call, never retry its capture.
    capture_watch_first_confirmation();
}

fn capture_watch_first_confirmation() {
    CAPTURE_FIRST_CONFIRMATION_WATCH.get_or_init(|| {
        capture_consent()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .observer_active = true;
        let spawn = std::thread::Builder::new()
            .name("mcu-capture-confirmation".into())
            .spawn(|| {
                let started = Instant::now();
                let until = started + Duration::from_secs(300);
                for delay in [1, 3, 6] {
                    std::thread::sleep(
                        (started + Duration::from_secs(delay))
                            .saturating_duration_since(Instant::now()),
                    );
                    let _ = capture_consent_status(unsafe { AXIsProcessTrusted() });
                }
                // An absolute five-minute cap prevents an unreadable or permanent prompt from
                // creating an unbounded background observer. Explicit passive reads still work.
                while Instant::now() < until && capture_consent_snapshot().unresolved {
                    std::thread::sleep(
                        (Instant::now() + Duration::from_secs(2))
                            .min(until)
                            .saturating_duration_since(Instant::now()),
                    );
                    if Instant::now() >= until {
                        break;
                    }
                    let _ = capture_consent_status(unsafe { AXIsProcessTrusted() });
                }
                capture_consent()
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .observer_active = false;
            });
        if spawn.is_err() {
            capture_consent()
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .observer_active = false;
        }
    });
}
