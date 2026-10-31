use crate::{OcrLine, OcrResult, OcrWord, ScreenCapture, TextReadOptions};
use objc2::{
    msg_send,
    rc::{Allocated, Retained},
    runtime::{AnyClass, AnyObject, Bool},
};
use objc2_foundation::{NSArray, NSRange, NSRect, NSString};
use std::sync::{
    Mutex,
    atomic::{AtomicBool, AtomicUsize, Ordering},
};

#[link(name = "Vision", kind = "framework")]
unsafe extern "C" {}
static VISION_JOBS: AtomicUsize = AtomicUsize::new(0);
static ACCURATE_READY: AtomicBool = AtomicBool::new(false);
static FAST_READY: AtomicBool = AtomicBool::new(false);
static ACCURATE_FAILED: AtomicBool = AtomicBool::new(false);
static ACCURATE_WARMUP_STARTED: AtomicBool = AtomicBool::new(false);
type CancelSlot = Arc<Mutex<Option<usize>>>;
type VisionOwners = std::collections::HashMap<
    String,
    std::collections::HashMap<u64, (RequestControl, CancelSlot, Option<String>)>,
>;
static VISION_OWNERS: std::sync::OnceLock<Mutex<VisionOwners>> = std::sync::OnceLock::new();
static VISION_JOB_IDS: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
fn vision_owners() -> &'static Mutex<VisionOwners> {
    VISION_OWNERS.get_or_init(|| Mutex::new(VisionOwners::new()))
}
struct VisionJob {
    id: u64,
    control: RequestControl,
}
impl Drop for VisionJob {
    fn drop(&mut self) {
        VISION_JOBS.fetch_sub(1, Ordering::AcqRel);
        {
            let mut owners = vision_owners()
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
pub(crate) fn jobs_for_session(session: &str) -> usize {
    vision_owners()
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .get(session)
        .map_or(0, std::collections::HashMap::len)
}
fn cancel_vision_slot(slot: &CancelSlot) {
    let slot = slot
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    if let Some(pointer) = *slot {
        unsafe {
            let _: () = msg_send![&*(pointer as *const AnyObject), cancel];
        }
    }
}
pub(crate) fn cancel_session_jobs(session: &str) {
    let jobs = vision_owners()
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .get(session)
        .map(|jobs| jobs.values().cloned().collect::<Vec<_>>())
        .unwrap_or_default();
    for (control, slot, _) in jobs {
        control.cancel();
        cancel_vision_slot(&slot);
    }
}
fn start_vision_job<T: Send + 'static>(
    control: &RequestControl,
    target: Option<String>,
    work: impl FnOnce(CancelSlot) -> Result<T, EngineError> + Send + 'static,
) -> Result<
    (
        std::sync::mpsc::Receiver<Result<T, EngineError>>,
        CancelSlot,
    ),
    EngineError,
> {
    control.check_before_dispatch()?;
    if VISION_JOBS
        .fetch_update(Ordering::AcqRel, Ordering::Acquire, |value| {
            (value < 2).then_some(value + 1)
        })
        .is_err()
    {
        return Err(error(
            "ocr_busy",
            "Two native Vision requests are still running; no further image work was admitted",
        ));
    }
    let slot: CancelSlot = Arc::new(Mutex::new(None));
    let worker_slot = slot.clone();
    let id = VISION_JOB_IDS.fetch_add(1, Ordering::Relaxed);
    vision_owners()
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .entry(control.session_id().into())
        .or_default()
        .insert(id, (control.clone(), slot.clone(), target));
    let job = VisionJob {
        id,
        control: control.clone(),
    };
    control.notify_cleanup_changed();
    let (sender, receiver) = std::sync::mpsc::sync_channel(1);
    if std::thread::Builder::new()
        .name("mcu-perception".into())
        .spawn(move || {
            let job = job;
            let result = job
                .control
                .check_before_dispatch()
                .and_then(|()| objc2::rc::autoreleasepool(|_| work(worker_slot.clone())));
            *worker_slot
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner) = None;
            drop(job);
            let _ = sender.send(result);
        })
        .is_err()
    {
        return Err(error(
            "ocr_failed",
            "Could not start the bounded Vision worker",
        ));
    }
    Ok((receiver, slot))
}
fn vision_job<T: Send + 'static>(
    control: &RequestControl,
    timeout_ms: u64,
    cold: bool,
    target: Option<String>,
    work: impl FnOnce(CancelSlot) -> Result<T, EngineError> + Send + 'static,
) -> Result<T, EngineError> {
    let (receiver, slot) = start_vision_job(control, target, work)?;
    let deadline = Instant::now() + std::time::Duration::from_millis(timeout_ms);
    let cancel = || cancel_vision_slot(&slot);
    loop {
        if let Err(error) = control.check_before_dispatch() {
            cancel();
            return Err(error);
        }
        if Instant::now() >= deadline {
            if !cold {
                cancel();
            }
            return Err(error(
                if cold {
                    "ocr_warming_up"
                } else {
                    "ocr_timeout"
                },
                if cold {
                    "The accurate on-device model is still preparing; use fast or read again after preparation"
                } else {
                    "Native recognition exceeded its bounded deadline; no late result was returned"
                },
            ));
        }
        match receiver.recv_timeout(std::time::Duration::from_millis(10)) {
            Ok(value) => {
                control.check_before_dispatch()?;
                return value;
            }
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {}
            Err(_) => {
                return Err(error(
                    "ocr_failed",
                    "Native Vision worker exited without a result",
                ));
            }
        }
    }
}
fn object(class: &'static std::ffi::CStr) -> Result<Retained<AnyObject>, EngineError> {
    let class = AnyClass::get(class).ok_or_else(|| {
        error(
            "ocr_unavailable",
            "Required public Vision class is unavailable",
        )
    })?;
    Ok(unsafe { msg_send![class, new] })
}
fn vision_perform(image: &CGImage, request: &AnyObject) -> Result<(), EngineError> {
    let class = AnyClass::get(c"VNImageRequestHandler")
        .ok_or_else(|| error("ocr_unavailable", "Vision handler is unavailable"))?;
    let dictionary = object(c"NSDictionary")?;
    let requests = NSArray::from_slice(&[request]);
    unsafe {
        let allocated: Allocated<AnyObject> = msg_send![class, alloc];
        let handler: Retained<AnyObject> = msg_send![allocated,initWithCGImage:image.as_ptr().cast::<objc2_core_graphics::CGImage>(),options:&*dictionary];
        let mut native_error: *mut AnyObject = std::ptr::null_mut();
        let success: Bool = msg_send![&*handler,performRequests:&*requests,error:&mut native_error];
        if !success.as_bool() {
            let detail = if native_error.is_null() {
                "no native error".into()
            } else {
                let domain: Retained<NSString> = msg_send![&*native_error, domain];
                let code: isize = msg_send![&*native_error, code];
                format!("{} {code}", domain.to_string())
            };
            return Err(error(
                "ocr_failed",
                &format!("The public Vision request failed ({detail})"),
            ));
        }
    }
    Ok(())
}
fn vision_bounds(object: &AnyObject) -> ElementFrame {
    let box_: NSRect = unsafe { msg_send![object, boundingBox] };
    ElementFrame {
        x: box_.origin.x,
        y: 1.0 - box_.origin.y - box_.size.height,
        width: box_.size.width,
        height: box_.size.height,
    }
}
fn normalized_screen(
    capture: &ScreenCapture,
    crop: ElementFrame,
    normalized: ElementFrame,
) -> ElementFrame {
    crate::perception_state::screen_rect(
        capture.frame,
        capture.pixel_width,
        capture.pixel_height,
        ElementFrame {
            x: crop.x + normalized.x * crop.width,
            y: crop.y + normalized.y * crop.height,
            width: normalized.width * crop.width,
            height: normalized.height * crop.height,
        },
    )
}
fn stable_text_id(text: &str, frame: ElementFrame, window: ElementFrame) -> String {
    let payload = format!(
        "{text}|{}|{}",
        ((frame.x - window.x) / 4.0).round() as i64,
        ((frame.y - window.y) / 4.0).round() as i64
    );
    let hash = payload.bytes().fold(0x811c9dc5u32, |state, value| {
        (state ^ u32::from(value)).wrapping_mul(0x01000193)
    });
    format!("t{hash:08x}")
}

pub(crate) fn cancel_operator_jobs(target: Option<&str>) {
    let jobs = vision_owners()
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .values()
        .flat_map(|jobs| jobs.values())
        .filter(|(_, _, key)| target.is_none_or(|target| key.as_deref() == Some(target)))
        .cloned()
        .collect::<Vec<_>>();
    for (control, slot, _) in jobs {
        control.cancel();
        cancel_vision_slot(&slot);
    }
}
