pub fn valid_domain(domain: &str) -> bool {
    // CFPreferences treats these CFString values as selectors, not bundle domains. Compare
    // their actual runtime values as well as rejecting aliases through bundle-ID syntax.
    let reserved = unsafe { [kCFPreferencesAnyApplication, kCFPreferencesCurrentApplication] };
    !domain.is_empty()
        && !["NSGlobalDomain", ".GlobalPreferences"].iter().any(|value| domain.eq_ignore_ascii_case(value))
        && !reserved.iter().any(|value| domain.eq_ignore_ascii_case(&unsafe { CFString::wrap_under_get_rule(*value) }.to_string()))
        && domain.len() <= 300
        && domain.contains('.')
        && domain.split('.').all(|label| !label.is_empty() && label.bytes().next().is_some_and(|byte| byte.is_ascii_alphanumeric()))
        && domain
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-'))
        && !domain.contains("..")
}

fn journal_dir() -> Option<PathBuf> {
    let home = std::env::var_os("HOME")?;
    Some(
        PathBuf::from(home)
            .join("Library/Application Support/macos-computer-use/substitutions/rust"),
    )
}

fn prepare_dir() -> std::io::Result<PathBuf> {
    let path = journal_dir().ok_or_else(|| std::io::Error::other("home unavailable"))?;
    fs::create_dir_all(&path)?;
    let metadata = fs::symlink_metadata(&path)?;
    if !metadata.is_dir() || metadata.file_type().is_symlink() {
        return Err(std::io::Error::other(
            "invalid substitution journal directory",
        ));
    }
    fs::set_permissions(&path, fs::Permissions::from_mode(0o700))?;
    Ok(path)
}

fn journal_path(directory: &Path, journal: &Journal) -> PathBuf {
    directory.join(format!("{}-{}.json", journal.domain, journal.owner_pid))
}

fn lock_domain(directory: &Path, domain: &str) -> std::io::Result<Option<File>> {
    let file = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(directory.join(format!("{domain}.lock")))?;
    // File::metadata uses fstat on the opened descriptor. Never chmod an existing alias:
    // a hard link could otherwise change another file's permissions before we refuse it.
    let metadata = file.metadata()?;
    if !metadata.is_file() || metadata.uid() != unsafe { libc::geteuid() }
        || metadata.nlink() != 1 || metadata.mode() & 0o7777 != 0o600
    {
        return Err(std::io::Error::other("unsafe substitution lock"));
    }
    // A live owner keeps this lock throughout suspension; a second owner never records the
    // first owner's false values as its own priors. A dead owner releases it automatically.
    let status = unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) };
    if status == 0 {
        Ok(Some(file))
    } else if std::io::Error::last_os_error().kind() == std::io::ErrorKind::WouldBlock {
        Ok(None)
    } else {
        Err(std::io::Error::last_os_error())
    }
}

fn save_journal(directory: &Path, journal: &Journal) -> std::io::Result<PathBuf> {
    let encoded = serde_json::to_vec(journal).map_err(std::io::Error::other)?;
    if encoded.len() > MAX_JOURNAL_BYTES || !recoverable_priors(journal) {
        return Err(std::io::Error::other("unrecoverable substitution journal"));
    }
    let path = journal_path(directory, journal);
    let temp = directory.join(format!(
        ".{}-{}-{}.tmp",
        journal.domain,
        journal.owner_pid,
        uuid::Uuid::new_v4()
    ));
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&temp)?;
    file.write_all(&encoded)?;
    file.sync_all()?;
    // Hard-link promotion is atomic and refuses to replace an older journal after PID reuse.
    fs::hard_link(&temp, &path)?;
    fs::remove_file(&temp)?;
    File::open(directory)?.sync_all()?;
    Ok(path)
}

fn remove_journal(directory: &Path, path: &Path) -> std::io::Result<()> {
    fs::remove_file(path)?;
    File::open(directory)?.sync_all()
}

fn read_value(domain: &str, key: &str) -> Option<CFType> {
    let domain = CFString::new(domain);
    let key = CFString::new(key);
    // SAFETY: all CF strings stay live during the call; Copy returns a retained plist.
    let raw = unsafe {
        CFPreferencesCopyValue(
            key.as_concrete_TypeRef(),
            domain.as_concrete_TypeRef(),
            kCFPreferencesCurrentUser,
            kCFPreferencesAnyHost,
        )
    };
    (!raw.is_null()).then(|| unsafe { CFType::wrap_under_create_rule(raw.cast()) })
}

fn write_value(domain: &str, key: &str, value: Option<&CFType>) {
    let domain = CFString::new(domain);
    let key = CFString::new(key);
    // SAFETY: all references stay live for CFPreferencesSetValue, and NULL removes a key.
    unsafe {
        CFPreferencesSetValue(
            key.as_concrete_TypeRef(),
            value.map_or(ptr::null(), CFType::as_CFTypeRef).cast(),
            domain.as_concrete_TypeRef(),
            kCFPreferencesCurrentUser,
            kCFPreferencesAnyHost,
        )
    }
}

fn synchronize(domain: &str) -> bool {
    let domain = CFString::new(domain);
    unsafe {
        CFPreferencesSynchronize(
            domain.as_concrete_TypeRef(),
            kCFPreferencesCurrentUser,
            kCFPreferencesAnyHost,
        ) != 0
    }
}

fn is_false(value: Option<&CFType>) -> bool {
    value
        .and_then(|value| value.clone().downcast::<CFBoolean>())
        .is_some_and(|value| !bool::from(value))
}

fn encode(value: &CFType) -> Option<String> {
    let data = create_data(
        value.as_CFTypeRef().cast(),
        kCFPropertyListBinaryFormat_v1_0,
    )
    .ok()?;
    if data.bytes().len() > MAX_PRIOR_HEX_BYTES / 2 {
        return None;
    }
    Some(
        data.bytes()
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect(),
    )
}

fn decode(encoded: &str) -> Option<CFType> {
    if !encoded.len().is_multiple_of(2) || encoded.len() > MAX_PRIOR_HEX_BYTES {
        return None;
    }
    let bytes = encoded
        .as_bytes()
        .as_chunks::<2>().0.iter()
        .map(|chunk| u8::from_str_radix(std::str::from_utf8(chunk).ok()?, 16).ok())
        .collect::<Option<Vec<_>>>()?;
    let (raw, _) = create_with_data(CFData::from_buffer(&bytes), 0).ok()?;
    Some(unsafe { CFType::wrap_under_create_rule(raw.cast()) })
}

fn same(a: Option<&CFType>, b: Option<&CFType>) -> bool {
    match (a, b) {
        (None, None) => true,
        (Some(a), Some(b)) => encode(a).zip(encode(b)).is_some_and(|(a, b)| a == b),
        _ => false,
    }
}

fn recoverable_priors(journal: &Journal) -> bool {
    journal.priors.values().all(|value| value.as_deref().is_none_or(|encoded| decode(encoded).is_some()))
}

fn restore(journal: &Journal) -> BTreeMap<String, String> {
    let mut outcome = BTreeMap::new();
    if !valid_domain(&journal.domain) || !recoverable_priors(journal) {
        return journal.written.iter().map(|key| (key.clone(), "restore_failed".to_owned())).collect();
    }
    // CFPreferences caches app domains. Refresh before comparing so a value changed by
    // the user while the owner was alive is not mistaken for our cached false value.
    if !synchronize(&journal.domain) {
        return journal.written.iter().map(|key| (key.clone(), "restore_failed".to_owned())).collect();
    }
    for key in &journal.written {
        let prior = match journal.priors.get(key) {
            Some(Some(encoded)) => match decode(encoded) {
                Some(value) => Some(value),
                None => {
                    outcome.insert(key.clone(), "restore_failed".to_owned());
                    continue;
                }
            },
            Some(None) => None,
            None => {
                outcome.insert(key.clone(), "restore_failed".to_owned());
                continue;
            }
        };
        let current = read_value(&journal.domain, key);
        if same(current.as_ref(), prior.as_ref()) {
            outcome.insert(key.clone(), "restored".to_owned());
        } else if is_false(current.as_ref()) {
            write_value(&journal.domain, key, prior.as_ref());
            outcome.insert(key.clone(), "restored".to_owned());
        } else {
            outcome.insert(key.clone(), "preserved_user_change".to_owned());
        }
    }
    let synchronized = synchronize(&journal.domain);
    for key in &journal.written {
        if outcome.get(key).is_some_and(|value| value == "restored") {
            let prior = journal
                .priors
                .get(key)
                .and_then(|value| value.as_deref())
                .and_then(decode);
            if !synchronized || !same(read_value(&journal.domain, key).as_ref(), prior.as_ref())
            {
                outcome.insert(key.clone(), "restore_failed".to_owned());
            }
        }
    }
    outcome
}

fn owner_start(pid: i32) -> Option<u64> {
    let mut info = std::mem::MaybeUninit::<libc::proc_bsdinfo>::zeroed();
    let size = i32::try_from(std::mem::size_of::<libc::proc_bsdinfo>()).ok()?;
    let read = unsafe {
        libc::proc_pidinfo(
            pid,
            libc::PROC_PIDTBSDINFO,
            0,
            info.as_mut_ptr().cast(),
            size,
        )
    };
    if read != size {
        return None;
    }
    let info = unsafe { info.assume_init() };
    Some(
        info.pbi_start_tvsec
            .saturating_mul(1_000_000)
            .saturating_add(info.pbi_start_tvusec),
    )
}

fn alive(journal: &Journal) -> bool {
    journal.owner_pid > 0 && owner_start(journal.owner_pid) == Some(journal.owner_start)
}

fn read_journal(path: &Path) -> Option<Journal> {
    if fs::symlink_metadata(path).ok()?.file_type().is_symlink() {
        return None;
    }
    let metadata = fs::metadata(path).ok()?;
    if !metadata.is_file() || metadata.len() > MAX_JOURNAL_BYTES as u64 {
        return None;
    }
    let mut encoded = Vec::new();
    File::open(path).ok()?.take(MAX_JOURNAL_BYTES as u64 + 1).read_to_end(&mut encoded).ok()?;
    if encoded.len() > MAX_JOURNAL_BYTES {
        return None;
    }
    let journal: Journal = serde_json::from_slice(&encoded).ok()?;
    if journal.version != 1
        || !valid_domain(&journal.domain)
        || journal.owner_pid <= 0
        || journal.owner_start == 0
        || journal.written.len() > KEYS.len()
        || journal.written.iter().collect::<std::collections::BTreeSet<_>>().len() != journal.written.len()
        || journal.priors.len() != journal.written.len()
        || !recoverable_priors(&journal)
        || journal
            .written
            .iter()
            .any(|key| !KEYS.contains(&key.as_str()) || !journal.priors.contains_key(key))
    {
        return None;
    }
    Some(journal)
}

fn recover_domain(directory: &Path, domain: &str) -> Vec<RecoveryReport> {
    let mut reports = Vec::new();
    if !valid_domain(domain) {
        return reports;
    }
    let Ok(entries) = fs::read_dir(directory) else {
        return reports;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|extension| extension.to_str()) != Some("json") {
            continue;
        }
        let Some(journal) = read_journal(&path) else {
            continue;
        };
        if journal.domain != domain || alive(&journal) {
            continue;
        }
        let keys = restore(&journal);
        let failed = keys.values().any(|status| status == "restore_failed");
        if !failed {
            let _ = remove_journal(directory, &path);
        }
        reports.push(RecoveryReport {
            domain: journal.domain,
            owner_pid: journal.owner_pid,
            restoration: if failed { "restore_failed" } else { "restored" }.to_owned(),
            keys,
        });
    }
    reports
}
pub fn recover_abandoned() -> Vec<RecoveryReport> {
    let Ok(directory) = prepare_dir() else {
        return Vec::new();
    };
    let Ok(entries) = fs::read_dir(&directory) else {
        return Vec::new();
    };
    let mut domains = std::collections::BTreeSet::new();
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|extension| extension.to_str()) != Some("json") {
            continue;
        }
        if let Some(journal) = read_journal(&path) {
            domains.insert(journal.domain);
        }
    }
    let mut reports = Vec::new();
    for domain in domains {
        if let Ok(Some(_lock)) = lock_domain(&directory, &domain) {
            reports.extend(recover_domain(&directory, &domain));
        }
    }
    reports
}
