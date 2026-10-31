// Liveness is retained until native callbacks actually release their job token.
static CAPTURE_JOBS: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
static CAPTURE_JOB_IDS: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
#[derive(Clone)]
struct CaptureJobOwner {
    control: RequestControl,
    target: Option<String>,
}
static CAPTURE_JOB_OWNERS: OnceLock<Mutex<HashMap<String, HashMap<u64, CaptureJobOwner>>>> =
    OnceLock::new();
fn capture_job_owners() -> &'static Mutex<HashMap<String, HashMap<u64, CaptureJobOwner>>> {
    CAPTURE_JOB_OWNERS.get_or_init(|| Mutex::new(HashMap::new()))
}
struct CaptureJob {
    id: u64,
    control: RequestControl,
}
impl CaptureJob {
    fn begin(
        control: &RequestControl,
        target: Option<String>,
    ) -> Result<std::sync::Arc<Self>, EngineError> {
        control.check_before_dispatch()?;
        CAPTURE_JOBS
            .fetch_update(
                std::sync::atomic::Ordering::AcqRel,
                std::sync::atomic::Ordering::Acquire,
                |value| (value < 16).then_some(value + 1),
            )
            .map_err(|_| {
                super::perception::error(
                    "capture_busy",
                    "Sixteen native capture jobs are still active; no further capture was admitted",
                )
            })?;
        let id = CAPTURE_JOB_IDS.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        capture_job_owners()
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .entry(control.session_id().into())
            .or_default()
            .insert(
                id,
                CaptureJobOwner {
                    control: control.clone(),
                    target,
                },
            );
        control.notify_cleanup_changed();
        Ok(std::sync::Arc::new(Self {
            id,
            control: control.clone(),
        }))
    }
}
impl Drop for CaptureJob {
    fn drop(&mut self) {
        CAPTURE_JOBS.fetch_sub(1, std::sync::atomic::Ordering::AcqRel);
        {
            let mut owners = capture_job_owners()
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if let Some(jobs) = owners.get_mut(self.control.session_id()) {
                jobs.remove(&self.id);
                if jobs.is_empty() {
                    owners.remove(self.control.session_id());
                }
            }
        }
        self.control.notify_cleanup_changed();
    }
}
pub(super) fn pending_capture_jobs() -> usize {
    CAPTURE_JOBS.load(std::sync::atomic::Ordering::Acquire)
}
pub(super) fn capture_jobs_for_session(session: &str) -> usize {
    capture_job_owners()
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .get(session)
        .map_or(0, HashMap::len)
}
pub(super) fn cancel_capture_jobs(session: &str) {
    let controls = capture_job_owners()
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .get(session)
        .map(|jobs| {
            jobs.values()
                .map(|owner| owner.control.clone())
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    for control in controls {
        control.cancel();
    }
}
pub(super) fn pending_capture_confirmation() -> bool {
    let status = capture_consent_snapshot();
    status.unresolved || status.prompt == CapturePromptState::Visible
}

pub(super) fn cancel_operator_capture_jobs(target: Option<&str>) {
    let controls = capture_job_owners()
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .values()
        .flat_map(|jobs| jobs.values())
        .filter(|owner| target.is_none_or(|target| owner.target.as_deref() == Some(target)))
        .map(|owner| owner.control.clone())
        .collect::<Vec<_>>();
    for control in controls {
        control.cancel();
    }
}
