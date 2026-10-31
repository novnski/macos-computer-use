// Read-only liveness for restart admission, including native callbacks that outlive cancelled
// callers. No callback creates new work after cancellation merely to drain this counter.
static CAPTURE_JOBS: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
struct CaptureJob;
impl CaptureJob {
    fn begin() -> std::sync::Arc<Self> {
        CAPTURE_JOBS.fetch_add(1, std::sync::atomic::Ordering::AcqRel);
        std::sync::Arc::new(Self)
    }
}
impl Drop for CaptureJob {
    fn drop(&mut self) {
        CAPTURE_JOBS.fetch_sub(1, std::sync::atomic::Ordering::AcqRel);
    }
}
pub(super) fn pending_capture_jobs() -> usize {
    CAPTURE_JOBS.load(std::sync::atomic::Ordering::Acquire)
}
pub(super) fn pending_capture_confirmation() -> bool {
    let status = capture_consent_snapshot();
    status.unresolved || status.prompt == CapturePromptState::Visible
}
