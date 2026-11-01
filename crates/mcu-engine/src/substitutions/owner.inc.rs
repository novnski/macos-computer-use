fn sandboxed(app: &RunningApplication) -> Option<bool> {
    let native = NSRunningApplication::runningApplicationWithProcessIdentifier(app.pid)?;
    let path = native.bundleURL()?.path()?.to_string();
    let url = CFURL::from_path(path, true)?;
    let mut code: *const c_void = ptr::null();
    let created =
        unsafe { SecStaticCodeCreateWithPath(url.as_concrete_TypeRef().cast(), 0, &mut code) };
    if created != 0 || code.is_null() {
        return None;
    }
    let mut info: core_foundation_sys::dictionary::CFDictionaryRef = ptr::null();
    let copied = unsafe { SecCodeCopySigningInformation(code, 2, &mut info) };
    unsafe { CFRelease(code.cast()) };
    if copied != 0 || info.is_null() {
        return None;
    }
    let signing: CFDictionary<CFString, CFType> =
        unsafe { CFDictionary::wrap_under_create_rule(info.cast()) };
    let entitlements_key =
        unsafe { CFString::wrap_under_get_rule(kSecCodeInfoEntitlementsDict.cast()) };
    let value = signing
        .find(entitlements_key)
        .and_then(|value| value.downcast::<CFDictionary>())
        .is_some_and(|dictionary| {
            let typed: CFDictionary<CFString, CFType> =
                unsafe { CFDictionary::wrap_under_get_rule(dictionary.as_concrete_TypeRef()) };
            typed
                .find(CFString::new("com.apple.security.app-sandbox"))
                .and_then(|value| value.downcast::<CFBoolean>())
                .is_some_and(bool::from)
        });
    Some(value)
}

pub struct SubstitutionSuspension {
    child: Child,
    stdin: Option<ChildStdin>,
    stdout: ChildStdout,
    buffer: Vec<u8>,
    report: SubstitutionReport,
    ready_received: bool,
}

impl SubstitutionSuspension {
    pub fn begin(
        app: &RunningApplication,
        mut check: impl FnMut() -> Result<(), EngineError>,
    ) -> Result<(Option<Self>, SubstitutionReport), EngineError> {
        let Some(domain) = app.bundle_id.as_deref() else {
            return Ok((
                None,
                SubstitutionReport::skipped("unavailable_no_bundle_id", None),
            ));
        };
        if !valid_domain(domain) {
            return Ok((
                None,
                SubstitutionReport::skipped("unavailable_no_bundle_id", None),
            ));
        }
        match sandboxed(app) {
            Some(true) => {
                return Ok((
                    None,
                    SubstitutionReport::skipped(
                        "unavailable_sandboxed",
                        Some(domain.to_owned()),
                    ),
                ));
            }
            None => {
                return Ok((
                    None,
                    SubstitutionReport::skipped(
                        "unavailable_signature",
                        Some(domain.to_owned()),
                    ),
                ));
            }
            Some(false) => {}
        }
        let current =
            std::env::current_exe().map_err(|_| EngineError::SubstitutionGuardFailed)?;
        let helper = current.with_file_name("mcu-substitution-guard");
        let (binary, flag) = if helper.is_file() {
            (helper, None)
        } else if current.file_name().is_some_and(|name| name == "mcu-server") {
            (current, Some("--substitution-guard"))
        } else {
            return Err(EngineError::SubstitutionGuardFailed);
        };
        let mut command = Command::new(binary);
        if let Some(flag) = flag {
            command.arg(flag);
        }
        let mut child = command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|_| EngineError::SubstitutionGuardFailed)?;
        let stdin = child
            .stdin
            .take()
            .ok_or(EngineError::SubstitutionGuardFailed)?;
        let stdout = child
            .stdout
            .take()
            .ok_or(EngineError::SubstitutionGuardFailed)?;
        let flags = unsafe { libc::fcntl(stdout.as_raw_fd(), libc::F_GETFL) };
        if flags < 0 || unsafe { libc::fcntl(stdout.as_raw_fd(), libc::F_SETFL, flags | libc::O_NONBLOCK) } < 0 {
            drop(stdin);
            let _ = child.wait();
            return Err(EngineError::SubstitutionGuardFailed);
        }
        let request = serde_json::to_vec(&GuardRequest {
            domain: domain.to_owned(),
            seconds: OWNER_SECONDS,
        })
        .map_err(|_| EngineError::SubstitutionGuardFailed)?;
        let mut owner = Self {
            child,
            stdin: Some(stdin),
            stdout,
            buffer: Vec::new(),
            report: SubstitutionReport::skipped("app_domain", Some(domain.to_owned())),
            ready_received: false,
        };
        let stdin = owner.stdin.as_mut().expect("new owner has stdin");
        if stdin.write_all(&request).and_then(|_| stdin.write_all(b"\n")).is_err() {
            return Err(owner.rollback_error(EngineError::SubstitutionGuardFailed));
        }
        let deadline = Instant::now() + Duration::from_secs(3);
        loop {
            if let Err(error) = check() {
                return Err(owner.rollback_error(error));
            }
            let event = match owner.poll_event() {
                Ok(value) => value,
                Err(error) => {
                    return Err(owner.rollback_error(error));
                }
            };
            if let Some(event) = event {
                match event {
                    GuardEvent::Ready {
                        suspended,
                        already_off,
                    } => {
                        if !owner.accept_ready(suspended, already_off) || owner.child.try_wait().ok().flatten().is_some() {
                            return Err(owner.rollback_error(EngineError::SubstitutionGuardFailed));
                        }
                        let report = owner.report.clone();
                        return Ok((Some(owner), report));
                    }
                    GuardEvent::Error { code } => {
                        return Err(if !owner.accept_error(&code) {
                            EngineError::SubstitutionRestoreUnconfirmed
                        } else if code == "substitution_journal_failed" {
                            EngineError::SubstitutionJournalFailed
                        } else {
                            EngineError::SubstitutionGuardFailed
                        });
                    }
                    GuardEvent::Finished { reason, restoration } => {
                        owner.accept_finished(reason, restoration);
                        return Err(if owner.report.restoration_confirmed() { EngineError::SubstitutionGuardFailed } else { EngineError::SubstitutionRestoreUnconfirmed });
                    }
                }
            }
            if owner.child.try_wait().ok().flatten().is_some() {
                return Err(owner.rollback_error(EngineError::SubstitutionGuardFailed));
            }
            if Instant::now() >= deadline {
                return Err(owner.rollback_error(EngineError::SubstitutionGuardTimeout));
            }
            thread::sleep(Duration::from_millis(10));
        }
    }

    fn rollback_error(self, error: EngineError) -> EngineError {
        if self.finish().restoration_confirmed() { error } else { EngineError::SubstitutionRestoreUnconfirmed }
    }

    fn accept_ready(&mut self, suspended: Vec<String>, already_off: Vec<String>) -> bool {
        let unique = suspended.iter().chain(&already_off).collect::<std::collections::BTreeSet<_>>();
        if self.ready_received || unique.len() != KEYS.len() || suspended.len() + already_off.len() != KEYS.len()
            || unique.iter().any(|key| !KEYS.contains(&key.as_str()))
        {
            return false;
        }
        self.report.suspended = suspended;
        self.report.already_off = already_off;
        self.ready_received = true;
        true
    }

    fn accept_error(&mut self, code: &str) -> bool {
        // These errors are emitted only before mutation or after confirmed setup rollback.
        // Any unknown error, or an error after ready, cannot prove restoration.
        let restored = !self.ready_received && matches!(code,
            "substitution_guard_invalid" | "substitution_guard_busy" | "substitution_guard_failed" | "substitution_journal_failed");
        self.report.restoration = Some(if restored { "restored" } else { "unconfirmed" }.to_owned());
        restored
    }

    fn accept_finished(&mut self, reason: String, restoration: BTreeMap<String, String>) -> bool {
        if !self.ready_received || !matches!(reason.as_str(), "closed" | "terminated" | "deadline")
            || restoration.iter().any(|(key, status)| !KEYS.contains(&key.as_str())
                || !matches!(status.as_str(), "restored" | "preserved_user_change" | "restore_failed"))
            || restoration.len() != self.report.suspended.len()
            || self.report.suspended.iter().any(|key| !restoration.contains_key(key))
        {
            self.report.restoration = Some("unconfirmed".to_owned());
            return false;
        }
        self.report.reason = Some(reason);
        self.report.restoration = Some(if restoration.values().any(|status| status == "restore_failed") { "restore_failed" } else { "restored" }.to_owned());
        self.report.keys = restoration;
        true
    }

    fn poll_event(&mut self) -> Result<Option<GuardEvent>, EngineError> {
        let mut bytes = [0_u8; 4096];
        loop {
            match self.stdout.read(&mut bytes) {
                Ok(0) => break,
                Ok(n) => {
                    self.buffer.extend_from_slice(&bytes[..n]);
                    if self.buffer.len() > 16_384 {
                        return Err(EngineError::SubstitutionGuardFailed);
                    }
                }
                Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => break,
                Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(_) => return Err(EngineError::SubstitutionGuardFailed),
            }
        }
        let Some(end) = self.buffer.iter().position(|byte| *byte == b'\n') else {
            return Ok(None);
        };
        let line = self.buffer.drain(..=end).collect::<Vec<_>>();
        serde_json::from_slice(&line)
            .map(Some)
            .map_err(|_| EngineError::SubstitutionGuardFailed)
    }

    pub fn finish(mut self) -> SubstitutionReport {
        self.stdin.take();
        let deadline = Instant::now() + Duration::from_secs(2);
        while Instant::now() < deadline {
            // Once wait reports exit, every final byte is in the pipe. Drain all complete
            // events before interpreting that exit; ready+finished can arrive together.
            let exited = self.child.try_wait().ok().flatten().is_some();
            for _ in 0..32 {
                match self.poll_event() {
                    Ok(Some(GuardEvent::Ready { suspended, already_off })) => {
                        self.accept_ready(suspended, already_off);
                    }
                    Ok(Some(GuardEvent::Finished { reason, restoration })) => {
                        self.accept_finished(reason, restoration);
                        return self.report.clone();
                    }
                    Ok(Some(GuardEvent::Error { code })) => {
                        self.accept_error(&code);
                        return self.report.clone();
                    }
                    Ok(None) => break,
                    Err(_) => continue,
                }
            }
            if exited {
                break;
            }
            thread::sleep(Duration::from_millis(10));
        }
        self.report.restoration = Some("unconfirmed".to_owned());
        self.report.clone()
    }
}

impl Drop for SubstitutionSuspension {
    fn drop(&mut self) {
        // Closing is also the unwind/error path. Never terminate an owner that may still
        // need to restore. Reap it independently without extending the action deadline.
        self.stdin.take();
        if self.child.try_wait().ok().flatten().is_none() {
            let pid = self.child.id() as i32;
            let _ = thread::Builder::new().name("mcu-substitution-reap".to_owned()).spawn(move || {
                unsafe { libc::waitpid(pid, ptr::null_mut(), 0) };
            });
        }
    }
}
