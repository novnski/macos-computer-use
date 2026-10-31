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
struct VisionJob;
impl Drop for VisionJob {
    fn drop(&mut self) {
        VISION_JOBS.fetch_sub(1, Ordering::AcqRel);
    }
}
type CancelSlot = Arc<Mutex<Option<usize>>>;
fn vision_job<T: Send + 'static>(
    control: &RequestControl,
    timeout_ms: u64,
    cold: bool,
    work: impl FnOnce(CancelSlot) -> Result<T, EngineError> + Send + 'static,
) -> Result<T, EngineError> {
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
    let (sender, receiver) = std::sync::mpsc::sync_channel(1);
    if std::thread::Builder::new()
        .name("mcu-perception".into())
        .spawn(move || {
            let _job = VisionJob;
            let result = objc2::rc::autoreleasepool(|_| work(worker_slot.clone()));
            *worker_slot
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner) = None;
            let _ = sender.send(result);
        })
        .is_err()
    {
        VISION_JOBS.fetch_sub(1, Ordering::AcqRel);
        return Err(error(
            "ocr_failed",
            "Could not start the bounded Vision worker",
        ));
    }
    let deadline = Instant::now() + std::time::Duration::from_millis(timeout_ms);
    let cancel = || {
        let slot = slot
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some(pointer) = *slot {
            // SAFETY: the slot lock pins the request until cancellation has returned. VNRequest's
            // documented cancel method may be called while its handler performs on another thread.
            unsafe {
                let _: () = msg_send![&*(pointer as *const AnyObject), cancel];
            }
        }
    };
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
            return Err(error(
                "ocr_failed",
                "The public Vision request failed on this Mac",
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
