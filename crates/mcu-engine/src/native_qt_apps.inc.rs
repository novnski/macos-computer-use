    // Qt apps (docs/features/tool-loop.md, section 11t). Qt's accessibility bridge often accepts
    // AXPress without acting and reports few changes. The answer only words a hint: it never
    // changes an outcome, authority or dispatch, and an inconclusive scan just omits the hint.
    const QT_SCAN_BUDGET: Duration = Duration::from_millis(50);
    const QT_RECHECK: Duration = Duration::from_secs(2);
    const QT_KNOWN_LIMIT: usize = 256;
    const PROC_PIDREGIONPATHINFO: libc::c_int = 8;

    /// `struct proc_regionwithpathinfo` from <sys/proc_info.h>, which the libc crate leaves out.
    #[repr(C)]
    struct QtRegionWithPath {
        protection_inheritance_flags: [u32; 4],
        offset: u64,
        counters: [u32; 14],
        address: u64,
        size: u64,
        vnode_info: [u64; 19],
        path: [u8; 1024],
    }
    const _: () = assert!(std::mem::size_of::<QtRegionWithPath>() == 1272);
    const _: () = assert!(std::mem::offset_of!(QtRegionWithPath, address) == 80);

    /// Whether each process launch (PID, start time) is Qt, and when that was decided.
    type QtKnown = HashMap<(i32, u64), (bool, Instant)>;
    static QT_KNOWN: Mutex<Option<QtKnown>> = Mutex::new(None);

    fn is_qt_core_path(path: &str) -> bool {
        let name = path.rsplit('/').next().unwrap_or("");
        path.contains("/QtCore.framework/")
            || name.starts_with("libQt5Core")
            || name.starts_with("libQt6Core")
    }

    /// Walks the process's regions in address order, one call per region, bounded in time.
    /// proc_pidinfo reads a same-user process's mappings without any permission.
    fn maps_qt_core(pid: i32, budget: Duration) -> bool {
        let deadline = Instant::now() + budget;
        let size = std::mem::size_of::<QtRegionWithPath>();
        let mut address = 0_u64;
        // SAFETY: an all-zero value is valid for this plain-data struct.
        let mut region = unsafe { std::mem::zeroed::<QtRegionWithPath>() };
        while Instant::now() < deadline {
            // SAFETY: the buffer is writable and exactly the size passed with it.
            let read = unsafe {
                libc::proc_pidinfo(
                    pid,
                    PROC_PIDREGIONPATHINFO,
                    address,
                    (&raw mut region).cast(),
                    size as libc::c_int,
                )
            };
            if usize::try_from(read).ok() != Some(size) {
                return false;
            }
            if let Ok(path) = std::ffi::CStr::from_bytes_until_nul(&region.path)
                && let Ok(path) = path.to_str()
                && is_qt_core_path(path)
            {
                return true;
            }
            let next = region.address.saturating_add(region.size);
            if next <= address {
                return false;
            }
            address = next;
        }
        false
    }

    fn detect_qt_app(app: &RunningApplication) -> bool {
        if app.bundle_id.as_deref().is_some_and(|id| id.starts_with("com.apple.")) {
            return false;
        }
        let bundled = NSRunningApplication::runningApplicationWithProcessIdentifier(app.pid)
            .and_then(|native| native.bundleURL())
            .and_then(|url| url.path())
            .is_some_and(|path| {
                Path::new(&path.to_string())
                    .join("Contents/Frameworks/QtCore.framework")
                    .exists()
            });
        bundled || maps_qt_core(app.pid, QT_SCAN_BUDGET)
    }

    /// Remembered per process launch, so a reused PID starts over. Not Qt is checked again after
    /// 2 s, because some apps load Qt after launch.
    pub(super) fn is_qt_app(app: &RunningApplication) -> bool {
        let Ok(started) = input_process_started(app.pid) else {
            return false;
        };
        let key = (app.pid, started);
        let known = QT_KNOWN
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .as_ref()
            .and_then(|known| known.get(&key).copied());
        if let Some((qt, at)) = known
            && (qt || at.elapsed() < QT_RECHECK)
        {
            return qt;
        }
        let qt = detect_qt_app(app);
        let mut known = QT_KNOWN
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let known = known.get_or_insert_with(HashMap::new);
        if known.len() >= QT_KNOWN_LIMIT {
            known.clear();
        }
        known.insert(key, (qt, Instant::now()));
        qt
    }
