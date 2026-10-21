// AX messaging timeouts are advisory. Bound the waiting request independently; detached workers
// own passive reads only and cannot see lifecycle authority, focus guards or mutation closures.
static SYSTEM_AX_READS: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
const SYSTEM_AX_READ_LIMIT: usize = 4;

struct SystemReadPermit;

impl Drop for SystemReadPermit {
    fn drop(&mut self) {
        SYSTEM_AX_READS.fetch_sub(1, Ordering::AcqRel);
    }
}

// AXUIElement is an owned CoreFoundation remote accessibility proxy, not a target's NSWindow.
// This envelope transfers exclusive ownership of the retained proxies after the worker has
// finished all reads. The sender never accesses them again; no proxy is shared concurrently.
// Do not generalize this to arbitrary CF/AppKit objects or to a Send/Sync AXUIElement wrapper.
struct SystemWindowRead {
    rows: Vec<SystemWindow>,
    elements: Vec<AXUIElement>,
    truncated: bool,
}

// SAFETY: only the owned remote AX proxies described above cross this one-way handoff. The
// receiving request alone may later dispatch a mutation after its own fresh authority checks.
unsafe impl Send for SystemWindowRead {}

fn system_passive_read<T: Send + 'static>(
    control: &RequestControl,
    cap: Duration,
    read: impl FnOnce(&RequestControl) -> Result<T, EngineError> + Send + 'static,
) -> Result<T, EngineError> {
    control.check_before_dispatch()?;
    let ceiling = Instant::now() + cap;
    let deadline = control
        .deadline
        .map_or(ceiling, |deadline| deadline.min(ceiling));
    SYSTEM_AX_READS
        .fetch_update(Ordering::AcqRel, Ordering::Acquire, |active| {
            (active < SYSTEM_AX_READ_LIMIT).then_some(active + 1)
        })
        .map_err(|_| EngineError::AccessibilityRead("system_ax_capacity_exhausted".into()))?;
    let permit = SystemReadPermit;
    let (sender, receiver) = std::sync::mpsc::sync_channel(1);
    let mut worker_control = control.clone();
    worker_control.deadline = Some(deadline);
    std::thread::Builder::new()
        .name("mcu-system-passive-ax".into())
        .spawn(move || {
            let _permit = permit;
            let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                objc2::rc::autoreleasepool(|_| read(&worker_control))
            }))
            .unwrap_or_else(|_| {
                Err(EngineError::AccessibilityRead(
                    "system_ax_worker_failed".into(),
                ))
            });
            let _ = sender.send(result);
        })
        .map_err(|_| EngineError::AccessibilityRead("system_ax_worker_unavailable".into()))?;
    loop {
        control.check_before_dispatch()?;
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            control.check_before_dispatch()?;
            return Err(EngineError::AccessibilityRead("system_ax_deadline".into()));
        }
        match receiver.recv_timeout(remaining.min(Duration::from_millis(10))) {
            Ok(result) => {
                control.check_before_dispatch()?;
                if Instant::now() >= deadline {
                    return Err(EngineError::AccessibilityRead("system_ax_deadline".into()));
                }
                return result;
            }
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {}
            Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => {
                return Err(EngineError::AccessibilityRead(
                    "system_ax_worker_failed".into(),
                ));
            }
        }
    }
}
