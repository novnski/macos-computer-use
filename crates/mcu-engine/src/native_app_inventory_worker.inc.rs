// A hung plist or filesystem read must not occupy the system AX reader pool.
static INVENTORY_READS: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
const INVENTORY_READ_LIMIT: usize = 2;
struct InventoryReadPermit;
impl Drop for InventoryReadPermit {
    fn drop(&mut self) { INVENTORY_READS.fetch_sub(1, Ordering::AcqRel); }
}
fn inventory_passive_read<T: Send + 'static>(
    control: &RequestControl,
    read: impl FnOnce(&RequestControl) -> Result<T, EngineError> + Send + 'static,
) -> Result<T, EngineError> {
    control.check_before_dispatch()?;
    let ceiling = Instant::now() + Duration::from_secs(10);
    let deadline = control.deadline.map_or(ceiling, |deadline| deadline.min(ceiling));
    INVENTORY_READS.fetch_update(Ordering::AcqRel, Ordering::Acquire, |active| {
        (active < INVENTORY_READ_LIMIT).then_some(active + 1)
    }).map_err(|_| inventory_app_error("application inventory capacity exhausted"))?;
    let permit = InventoryReadPermit;
    let (sender, receiver) = std::sync::mpsc::sync_channel(1);
    let mut worker_control = control.clone();
    worker_control.deadline = Some(deadline);
    std::thread::Builder::new().name("mcu-app-inventory".into()).spawn(move || {
        let _permit = permit;
        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            objc2::rc::autoreleasepool(|_| read(&worker_control))
        })).unwrap_or_else(|_| Err(inventory_app_error("application inventory worker failed")));
        let _ = sender.send(result);
    }).map_err(|_| inventory_app_error("application inventory worker unavailable"))?;
    loop {
        control.check_before_dispatch()?;
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() { return Err(inventory_app_error("application inventory deadline")); }
        match receiver.recv_timeout(remaining.min(Duration::from_millis(10))) {
            Ok(result) => {
                control.check_before_dispatch()?;
                if Instant::now() >= deadline { return Err(inventory_app_error("application inventory deadline")); }
                return result;
            }
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {}
            Err(std::sync::mpsc::RecvTimeoutError::Disconnected) =>
                return Err(inventory_app_error("application inventory worker failed")),
        }
    }
}
