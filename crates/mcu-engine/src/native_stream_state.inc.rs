// Continuous ScreenCaptureKit window source. Only the newest native frame is retained.
// Privacy is applied by next_frame after fresh before/after AX scans; unmasked bytes never
// leave this private source and are erased when the stream stops.
use objc2::{
    Encode, Encoding, msg_send,
    rc::Retained,
    runtime::{AnyClass, AnyObject, AnyProtocol, Bool, ClassBuilder, Sel},
};
#[derive(Clone, Copy)]
#[repr(C)]
struct StreamTime {
    value: i64,
    timescale: i32,
    flags: u32,
    epoch: i64,
}
unsafe impl Encode for StreamTime {
    const ENCODING: Encoding = Encoding::Struct(
        "?",
        &[i64::ENCODING, i32::ENCODING, u32::ENCODING, i64::ENCODING],
    );
}
#[link(name = "CoreMedia", kind = "framework")]
unsafe extern "C" {
    fn CMSampleBufferGetImageBuffer(sample: *const c_void) -> *const c_void;
    fn CMSampleBufferGetSampleAttachmentsArray(
        sample: *const c_void,
        create: bool,
    ) -> *const c_void;
}
#[link(name = "VideoToolbox", kind = "framework")]
unsafe extern "C" {
    fn VTCreateCGImageFromCVPixelBuffer(
        buffer: *const c_void,
        options: *const c_void,
        image: *mut *mut core_graphics::sys::CGImage,
    ) -> i32;
}
#[link(name = "ScreenCaptureKit", kind = "framework")]
unsafe extern "C" {
    #[link_name = "SCStreamFrameInfoStatus"]
    static STREAM_FRAME_STATUS: *const c_void;
}
unsafe extern "C" {
    fn dispatch_queue_create(
        label: *const std::ffi::c_char,
        attributes: *const c_void,
    ) -> *mut c_void;
    fn dispatch_release(object: *mut c_void);
    fn dispatch_retain(object: *mut c_void);
}

#[derive(Default)]
struct StreamFrames {
    /// Advances on every complete frame and on every idle status with a retained frame.
    sequence: u64,
    /// Advances only when ScreenCaptureKit delivers new complete pixels.
    complete: u64,
    latest: Option<RawCapture>,
    failure: Option<&'static str>,
}
struct StreamState {
    frames: Mutex<StreamFrames>,
    width: u32,
    height: u32,
    scale: f64,
}
static STREAM_OUTPUTS: OnceLock<Mutex<HashMap<usize, std::sync::Weak<StreamState>>>> =
    OnceLock::new();
static STREAM_CLASS_LOCK: Mutex<()> = Mutex::new(());
static STREAM_OUTPUT_CLASS: OnceLock<&'static AnyClass> = OnceLock::new();
fn stream_outputs() -> &'static Mutex<HashMap<usize, std::sync::Weak<StreamState>>> {
    STREAM_OUTPUTS.get_or_init(|| Mutex::new(HashMap::new()))
}
fn stream_state(object: &AnyObject) -> Option<std::sync::Arc<StreamState>> {
    stream_outputs()
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .get(&((object as *const AnyObject) as usize))
        .and_then(std::sync::Weak::upgrade)
}
unsafe extern "C-unwind" fn stream_sample(
    object: *mut AnyObject,
    _selector: Sel,
    _stream: *mut AnyObject,
    sample: *const c_void,
    kind: isize,
) {
    if object.is_null() || kind != 0 || sample.is_null() {
        return;
    }
    let object = unsafe { &*object };
    let Some(state) = stream_state(object) else {
        return;
    };
    let result = objc2::rc::autoreleasepool(|_| {
        // SAFETY: sample and its attachments/image buffer are owned by SCK for this callback.
        let attachments = unsafe { CMSampleBufferGetSampleAttachmentsArray(sample, false) };
        if attachments.is_null() {
            return Err("recording_frame_status_unavailable");
        }
        let attachments: CFArray<CFDictionary<CFString, CFType>> =
            unsafe { CFArray::wrap_under_get_rule(attachments.cast()) };
        let Some(row) = attachments.get(0) else {
            return Err("recording_frame_status_unavailable");
        };
        let key = unsafe { CFString::wrap_under_get_rule(STREAM_FRAME_STATUS.cast()) };
        let status = dictionary_number(&row, &key).ok_or("recording_frame_status_unavailable")?;
        if status == 1 {
            return Ok(None);
        }
        if status != 0 {
            return Err("recording_stream_incomplete");
        }
        let buffer = unsafe { CMSampleBufferGetImageBuffer(sample) };
        if buffer.is_null() {
            return Err("recording_stream_incomplete");
        }
        let mut image = std::ptr::null_mut();
        if unsafe { VTCreateCGImageFromCVPixelBuffer(buffer, std::ptr::null(), &mut image) } != 0
            || image.is_null()
        {
            return Err("recording_frame_invalid");
        }
        let image = unsafe { core_graphics::image::CGImage::from_ptr(image) };
        cg_image_rgba(
            &image,
            state.scale,
            state.width as usize,
            state.height as usize,
        )
        .map(Some)
        .map_err(|_| "recording_geometry_changed")
    });
    let mut frames = state
        .frames
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    match result {
        Ok(Some(raw)) => {
            frames.latest = Some(raw);
            frames.sequence = frames.sequence.wrapping_add(1);
            frames.complete = frames.complete.wrapping_add(1);
        }
        Ok(None) => {
            if frames.latest.is_some() {
                frames.sequence = frames.sequence.wrapping_add(1);
            }
        }
        Err("recording_stream_incomplete") => {
            frames.latest = None;
        }
        Err(code) => {
            frames.latest = None;
            frames.failure = Some(code);
        }
    }
}
unsafe extern "C-unwind" fn stream_stopped(
    object: *mut AnyObject,
    _selector: Sel,
    _stream: *mut AnyObject,
    error: *mut AnyObject,
) {
    if object.is_null() {
        return;
    }
    let object = unsafe { &*object };
    let native_error = if error.is_null() {
        EngineError::Capture("ScreenCaptureKit stream stopped".into())
    } else {
        sck_error(unsafe { &*error.cast::<objc2_foundation::NSError>() })
    };
    let declined = matches!(native_error, EngineError::ScreenRecordingConsentRequired);
    capture_record_consent_outcome(&Err::<(), _>(native_error));
    if let Some(state) = stream_state(object) {
        let mut frames = state
            .frames
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        frames.latest = None;
        frames.failure = Some(if declined {
            "screen_recording_consent_required"
        } else {
            "recording_stream_stopped"
        });
    }
}
fn stream_output_class() -> Result<&'static AnyClass, EngineError> {
    if let Some(class) = STREAM_OUTPUT_CLASS.get() {
        return Ok(class);
    }
    let _registration = STREAM_CLASS_LOCK
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    if let Some(class) = STREAM_OUTPUT_CLASS.get() {
        return Ok(class);
    }
    let superclass = AnyClass::get(c"NSObject").ok_or_else(|| {
        super::perception::error("recording_stream_unavailable", "NSObject is unavailable")
    })?;
    let mut builder =
        ClassBuilder::new(c"MCURustPrivacyStreamOutput", superclass).ok_or_else(|| {
            super::perception::error(
                "recording_stream_unavailable",
                "Native stream delegate class could not register",
            )
        })?;
    if let Some(protocol) = AnyProtocol::get(c"SCStreamOutput") {
        builder.add_protocol(protocol);
    }
    if let Some(protocol) = AnyProtocol::get(c"SCStreamDelegate") {
        builder.add_protocol(protocol);
    }
    unsafe {
        builder.add_method(
            objc2::sel!(stream:didOutputSampleBuffer:ofType:),
            stream_sample
                as unsafe extern "C-unwind" fn(
                    *mut AnyObject,
                    Sel,
                    *mut AnyObject,
                    *const c_void,
                    isize,
                ),
        );
        builder.add_method(
            objc2::sel!(stream:didStopWithError:),
            stream_stopped
                as unsafe extern "C-unwind" fn(*mut AnyObject, Sel, *mut AnyObject, *mut AnyObject),
        );
    }
    let class = builder.register();
    let _ = STREAM_OUTPUT_CLASS.set(class);
    Ok(class)
}
struct StreamPointer(usize);
impl StreamPointer {
    fn take(mut self) -> usize {
        let pointer = self.0;
        self.0 = 0;
        pointer
    }
}
impl Drop for StreamPointer {
    fn drop(&mut self) {
        if self.0 != 0 {
            drop(unsafe { Retained::<AnyObject>::from_raw(self.0 as *mut AnyObject) });
        }
    }
}
struct StreamQueueKeep(usize);
impl Drop for StreamQueueKeep {
    fn drop(&mut self) {
        unsafe {
            dispatch_release(self.0 as *mut c_void);
        }
    }
}
pub(super) struct ScreenStream {
    job: std::sync::Arc<CaptureJob>,
    stream: Retained<AnyObject>,
    output: Retained<AnyObject>,
    queue: *mut c_void,
    state: std::sync::Arc<StreamState>,
    template: ScreenCapture,
    /// One configured frame interval. ScreenCaptureKit delivers nothing while content is static.
    interval: Duration,
    /// The complete-frame number whose secure geometry was last validated, and that geometry.
    validated: Mutex<Option<(u64, Vec<ElementFrame>)>>,
}
