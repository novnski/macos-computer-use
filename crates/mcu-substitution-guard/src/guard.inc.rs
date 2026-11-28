fn emit(event: &GuardEvent) {
    if let Ok(data) = serde_json::to_vec(event) {
        let mut out = std::io::stdout().lock();
        let _ = out.write_all(&data);
        let _ = out.write_all(b"\n");
        let _ = out.flush();
    }
}

extern "C" fn on_termination(_: i32) {
    TERMINATED.store(true, Ordering::Release);
}

fn parent_closed() -> bool {
    let mut byte = 0_u8;
    let read = unsafe { libc::read(libc::STDIN_FILENO, (&raw mut byte).cast(), 1) };
    read == 0
        || (read < 0
            && !matches!(std::io::Error::last_os_error().raw_os_error(),
        Some(code) if code == libc::EAGAIN || code == libc::EWOULDBLOCK || code == libc::EINTR))
}

fn setup_rollback(directory: &Path, path: Option<&PathBuf>, journal: &Journal) {
    let outcome = restore(journal);
    let failed = outcome.values().any(|status| status == "restore_failed");
    if !failed && let Some(path) = path {
        let _ = remove_journal(directory, path);
    }
    emit(&GuardEvent::Error {
        code: if failed { "substitution_restore_unconfirmed" } else { "substitution_guard_failed" }.to_owned(),
    });
}

pub fn run_guard_stdio() -> i32 {
    TERMINATED.store(false, Ordering::Release);
    unsafe {
        libc::signal(libc::SIGPIPE, libc::SIG_IGN);
        libc::signal(libc::SIGHUP, libc::SIG_IGN);
        libc::signal(
            libc::SIGTERM,
            on_termination as *const () as libc::sighandler_t,
        );
        libc::signal(
            libc::SIGINT,
            on_termination as *const () as libc::sighandler_t,
        );
    }
    let mut line = String::new();
    if BufReader::new(std::io::stdin().lock())
        .take(4097)
        .read_line(&mut line)
        .is_err()
        || line.len() > 4096
    {
        emit(&GuardEvent::Error {
            code: "substitution_guard_invalid".to_owned(),
        });
        return 1;
    }
    let Ok(request) = serde_json::from_str::<GuardRequest>(&line) else {
        emit(&GuardEvent::Error {
            code: "substitution_guard_invalid".to_owned(),
        });
        return 1;
    };
    if !valid_domain(&request.domain) || !request.seconds.is_finite() {
        emit(&GuardEvent::Error {
            code: "substitution_guard_invalid".to_owned(),
        });
        return 1;
    }
    let seconds = request.seconds.clamp(1.0, MAX_OWNER_SECONDS);
    let Ok(directory) = prepare_dir() else {
        emit(&GuardEvent::Error {
            code: "substitution_journal_failed".to_owned(),
        });
        return 1;
    };
    let Ok(Some(_lock)) = lock_domain(&directory, &request.domain) else {
        emit(&GuardEvent::Error {
            code: "substitution_guard_busy".to_owned(),
        });
        return 1;
    };
    if recover_domain(&directory, &request.domain).iter().any(|report| report.restoration != "restored") {
        emit(&GuardEvent::Error { code: "substitution_restore_unconfirmed".to_owned() });
        return 1;
    }
    // If recovery could not restore a prior journal, never record its false values as priors.
    let prefix = format!("{}-", request.domain);
    if fs::read_dir(&directory)
        .ok()
        .into_iter()
        .flatten()
        .flatten()
        .any(|entry| {
            entry
                .file_name()
                .to_str()
                .is_some_and(|name| name.starts_with(&prefix) && name.ends_with(".json"))
        })
    {
        emit(&GuardEvent::Error {
            code: "substitution_journal_failed".to_owned(),
        });
        return 1;
    }
    // Refresh the target app domain before recording exact priors. A failed refresh is
    // not evidence of absent preferences and must never authorize writes.
    if !synchronize(&request.domain) {
        emit(&GuardEvent::Error { code: "substitution_journal_failed".to_owned() });
        return 1;
    }
    let mut priors = BTreeMap::new();
    let mut already_off = Vec::new();
    for key in KEYS {
        let value = read_value(&request.domain, key);
        if is_false(value.as_ref()) {
            already_off.push(key.to_owned());
            continue;
        }
        let encoded = match value.as_ref() {
            Some(value) => match encode(value) {
                Some(encoded) => Some(encoded),
                None => {
                    emit(&GuardEvent::Error {
                        code: "substitution_journal_failed".to_owned(),
                    });
                    return 1;
                }
            },
            None => None,
        };
        priors.insert(key.to_owned(), encoded);
    }
    let pid = std::process::id() as i32;
    let Some(start) = owner_start(pid) else {
        emit(&GuardEvent::Error {
            code: "substitution_guard_failed".to_owned(),
        });
        return 1;
    };
    let written = priors.keys().cloned().collect::<Vec<_>>();
    let created = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default();
    let worker_pid = unsafe { libc::getppid() };
    let journal = Journal {
        version: 1,
        domain: request.domain,
        owner_pid: pid,
        owner_start: start,
        worker_pid,
        worker_start: owner_start(worker_pid).unwrap_or(0),
        created: created.as_secs(),
        deadline: created.as_millis() as u64 + (seconds * 1_000.0) as u64,
        priors,
        written: written.clone(),
    };
    let path = if written.is_empty() {
        None
    } else {
        match save_journal(&directory, &journal) {
            Ok(path) => Some(path),
            Err(_) => {
                emit(&GuardEvent::Error {
                    code: "substitution_journal_failed".to_owned(),
                });
                return 1;
            }
        }
    };
    let off = CFBoolean::false_value().as_CFType();
    for key in &written {
        write_value(&journal.domain, key, Some(&off));
    }
    let synchronized = synchronize(&journal.domain);
    if !synchronized
        || written
            .iter()
            .any(|key| !is_false(read_value(&journal.domain, key).as_ref()))
    {
        setup_rollback(&directory, path.as_ref(), &journal);
        return 1;
    }
    let flags = unsafe { libc::fcntl(libc::STDIN_FILENO, libc::F_GETFL) };
    if flags < 0 || unsafe { libc::fcntl(libc::STDIN_FILENO, libc::F_SETFL, flags | libc::O_NONBLOCK) } < 0 {
        setup_rollback(&directory, path.as_ref(), &journal);
        return 1;
    }
    emit(&GuardEvent::Ready { suspended: written.clone(), already_off });
    let deadline = Instant::now() + Duration::from_secs_f64(seconds);
    while !TERMINATED.load(Ordering::Acquire) && Instant::now() < deadline && !parent_closed() {
        thread::sleep(Duration::from_millis(20));
    }
    let reason = if TERMINATED.load(Ordering::Acquire) {
        "terminated"
    } else if Instant::now() >= deadline {
        "deadline"
    } else {
        "closed"
    };
    let outcome = if written.is_empty() {
        BTreeMap::new()
    } else {
        restore(&journal)
    };
    if !outcome.values().any(|status| status == "restore_failed")
        && let Some(path) = path.as_ref()
    {
        let _ = remove_journal(&directory, path);
    }
    emit(&GuardEvent::Finished {
        reason: reason.to_owned(),
        restoration: outcome,
    });
    0
}
