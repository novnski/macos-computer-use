//! Public AVFoundation/CoreVideo ABI. Objects are confined to the recording thread.
//! The ABI and constants mirror the macOS SDK AVAssetWriter/Input and CMTime headers.
use super::{EngineError, RequestControl, failure};
use block2::RcBlock;
use core_foundation::{
    base::TCFType, dictionary::CFDictionary, number::CFNumber, string::CFString, url::CFURL,
};
use objc2::{
    Encode, Encoding, class, msg_send,
    rc::{Allocated, Retained},
    runtime::AnyObject,
};
use std::{
    ffi::c_void,
    io::Cursor,
    path::Path,
    sync::mpsc,
    time::{Duration, Instant},
};

#[repr(C)]
#[derive(Clone, Copy)]
struct MediaTime {
    value: i64,
    timescale: i32,
    flags: u32,
    epoch: i64,
}
unsafe impl Encode for MediaTime {
    const ENCODING: Encoding = Encoding::Struct(
        "?",
        &[i64::ENCODING, i32::ENCODING, u32::ENCODING, i64::ENCODING],
    );
}
fn time(value: u64, fps: u8) -> MediaTime {
    MediaTime {
        value: value as i64,
        timescale: i32::from(fps),
        flags: 1,
        epoch: 0,
    }
}

#[link(name = "AVFoundation", kind = "framework")]
unsafe extern "C" {
    static AVVideoCodecKey: *const c_void;
    static AVVideoWidthKey: *const c_void;
    static AVVideoHeightKey: *const c_void;
    static AVVideoCodecTypeH264: *const c_void;
    static AVMediaTypeVideo: *const AnyObject;
    static AVFileTypeMPEG4: *const AnyObject;
}
#[link(name = "CoreVideo", kind = "framework")]
unsafe extern "C" {
    static kCVPixelBufferPixelFormatTypeKey: *const c_void;
    static kCVPixelBufferWidthKey: *const c_void;
    static kCVPixelBufferHeightKey: *const c_void;
    static kCVPixelBufferIOSurfacePropertiesKey: *const c_void;
    fn CVPixelBufferCreate(
        allocator: *const c_void,
        width: usize,
        height: usize,
        format: u32,
        attributes: *const c_void,
        output: *mut *mut c_void,
    ) -> i32;
    fn CVPixelBufferLockBaseAddress(buffer: *mut c_void, flags: u64) -> i32;
    fn CVPixelBufferUnlockBaseAddress(buffer: *mut c_void, flags: u64) -> i32;
    fn CVPixelBufferGetBaseAddress(buffer: *mut c_void) -> *mut u8;
    fn CVPixelBufferGetBytesPerRow(buffer: *mut c_void) -> usize;
    fn CVPixelBufferRelease(buffer: *mut c_void);
    fn CVPixelBufferRetain(buffer: *mut c_void) -> *mut c_void;
}

pub(super) struct Writer {
    writer: Retained<AnyObject>,
    input: Retained<AnyObject>,
    adaptor: Retained<AnyObject>,
    pixel_attributes: CFDictionary<CFString, core_foundation::base::CFType>,
    width: u32,
    height: u32,
    fps: u8,
    finished: bool,
    last_buffer: *mut c_void,
}
impl Writer {
    pub fn new(path: &Path, width: u32, height: u32, fps: u8) -> Result<Self, EngineError> {
        if width < 2
            || height < 2
            || width > 3840
            || height > 3840
            || !width.is_multiple_of(2)
            || !height.is_multiple_of(2)
        {
            return Err(failure(
                "recording_dimensions_unsupported",
                "H.264 recording requires even dimensions from 2 through 3840 pixels; no implicit crop or scale is applied",
            ));
        }
        let url = CFURL::from_path(path, false).ok_or_else(|| {
            failure(
                "recording_storage_failed",
                "Output URL could not be created",
            )
        })?;
        // SAFETY: framework constants are immortal CF strings. All selector signatures below are
        // the public macOS SDK declarations; writer objects remain on this single owner thread.
        unsafe {
            let keys = [
                CFString::wrap_under_get_rule(AVVideoCodecKey.cast()),
                CFString::wrap_under_get_rule(AVVideoWidthKey.cast()),
                CFString::wrap_under_get_rule(AVVideoHeightKey.cast()),
            ];
            let codec = CFString::wrap_under_get_rule(AVVideoCodecTypeH264.cast());
            let settings = CFDictionary::from_CFType_pairs(&[
                (keys[0].clone(), codec.as_CFType()),
                (
                    keys[1].clone(),
                    CFNumber::from(i64::from(width)).as_CFType(),
                ),
                (
                    keys[2].clone(),
                    CFNumber::from(i64::from(height)).as_CFType(),
                ),
            ]);
            let allocated: Allocated<AnyObject> = msg_send![class!(AVAssetWriter), alloc];
            let writer: Option<Retained<AnyObject>> = msg_send![allocated, initWithURL: url.as_concrete_TypeRef().cast::<AnyObject>(), fileType: AVFileTypeMPEG4, error: std::ptr::null_mut::<*mut AnyObject>()];
            let writer = writer.ok_or_else(|| {
                failure(
                    "recording_writer_failed",
                    "AVAssetWriter initialization failed",
                )
            })?;
            let input: Retained<AnyObject> = msg_send![class!(AVAssetWriterInput), assetWriterInputWithMediaType: AVMediaTypeVideo, outputSettings: settings.as_concrete_TypeRef().cast::<AnyObject>()];
            let _: () = msg_send![&input, setExpectsMediaDataInRealTime: true];
            let can_add: bool = msg_send![&writer, canAddInput: &*input];
            if !can_add {
                return Err(failure(
                    "recording_writer_failed",
                    "H.264 video input is unavailable",
                ));
            }
            let _: () = msg_send![&writer, addInput: &*input];
            let pixel_keys = [
                CFString::wrap_under_get_rule(kCVPixelBufferPixelFormatTypeKey.cast()),
                CFString::wrap_under_get_rule(kCVPixelBufferWidthKey.cast()),
                CFString::wrap_under_get_rule(kCVPixelBufferHeightKey.cast()),
                CFString::wrap_under_get_rule(kCVPixelBufferIOSurfacePropertiesKey.cast()),
            ];
            let surface_properties: CFDictionary<CFString, core_foundation::base::CFType> =
                CFDictionary::from_CFType_pairs(&[]);
            let pixel_attributes = CFDictionary::from_CFType_pairs(&[
                (
                    pixel_keys[0].clone(),
                    CFNumber::from(i64::from(u32::from_be_bytes(*b"BGRA"))).as_CFType(),
                ),
                (
                    pixel_keys[1].clone(),
                    CFNumber::from(i64::from(width)).as_CFType(),
                ),
                (
                    pixel_keys[2].clone(),
                    CFNumber::from(i64::from(height)).as_CFType(),
                ),
                (pixel_keys[3].clone(), surface_properties.as_CFType()),
            ]);
            let adaptor: Retained<AnyObject> = msg_send![class!(AVAssetWriterInputPixelBufferAdaptor), assetWriterInputPixelBufferAdaptorWithAssetWriterInput: &*input, sourcePixelBufferAttributes: pixel_attributes.as_concrete_TypeRef().cast::<AnyObject>()];
            let started: bool = msg_send![&writer, startWriting];
            if !started {
                return Err(failure(
                    "recording_writer_failed",
                    "AVAssetWriter did not start",
                ));
            }
            let _: () = msg_send![&writer, startSessionAtSourceTime: time(0, fps)];
            Ok(Self {
                writer,
                input,
                adaptor,
                pixel_attributes,
                width,
                height,
                fps,
                finished: false,
                last_buffer: std::ptr::null_mut(),
            })
        }
    }
    pub fn append(
        &mut self,
        png: &[u8],
        slot: u64,
        control: &RequestControl,
    ) -> Result<(), EngineError> {
        let mut reader = png::Decoder::new(Cursor::new(png))
            .read_info()
            .map_err(|_| {
                failure(
                    "recording_frame_invalid",
                    "Privacy-masked PNG could not be decoded",
                )
            })?;
        let length = reader
            .output_buffer_size()
            .ok_or_else(|| failure("recording_frame_invalid", "PNG size unavailable"))?;
        if length > 3840 * 3840 * 4 {
            return Err(failure(
                "recording_frame_invalid",
                "PNG exceeds recording buffer bound",
            ));
        }
        let mut pixels = vec![0; length];
        let info = reader
            .next_frame(&mut pixels)
            .map_err(|_| failure("recording_frame_invalid", "PNG could not be decoded"))?;
        if info.width != self.width
            || info.height != self.height
            || info.color_type != png::ColorType::Rgba
            || info.bit_depth != png::BitDepth::Eight
        {
            return Err(failure(
                "recording_geometry_changed",
                "Window pixel dimensions changed; recording was discarded",
            ));
        }
        let deadline = Instant::now() + Duration::from_millis(500);
        while !unsafe { msg_send![&self.input, isReadyForMoreMediaData] } {
            control.check_before_dispatch()?;
            if Instant::now() >= deadline {
                return Err(failure(
                    "recording_backpressure",
                    "Encoder did not accept a frame within 500ms",
                ));
            }
            std::thread::sleep(Duration::from_millis(2));
        }
        control.check_before_dispatch()?;
        let mut buffer = std::ptr::null_mut();
        // SAFETY: Create returns a retained buffer; the allocation is locked until all rows are
        // copied, then unlocked and released after the adaptor's synchronous append call.
        unsafe {
            if CVPixelBufferCreate(
                std::ptr::null(),
                self.width as usize,
                self.height as usize,
                u32::from_be_bytes(*b"BGRA"),
                self.pixel_attributes.as_concrete_TypeRef().cast(),
                &mut buffer,
            ) != 0
                || buffer.is_null()
            {
                return Err(failure(
                    "recording_buffer_failed",
                    "CoreVideo allocation failed",
                ));
            }
            let result = self.copy_append(buffer, &pixels, slot);
            if result.is_ok() {
                if !self.last_buffer.is_null() {
                    CVPixelBufferRelease(self.last_buffer);
                }
                self.last_buffer = CVPixelBufferRetain(buffer);
            }
            CVPixelBufferRelease(buffer);
            result
        }
    }
    unsafe fn copy_append(
        &self,
        buffer: *mut c_void,
        pixels: &[u8],
        slot: u64,
    ) -> Result<(), EngineError> {
        unsafe {
            if CVPixelBufferLockBaseAddress(buffer, 0) != 0 {
                return Err(failure("recording_buffer_failed", "CoreVideo lock failed"));
            }
            let base = CVPixelBufferGetBaseAddress(buffer);
            let stride = CVPixelBufferGetBytesPerRow(buffer);
            if base.is_null() || stride < self.width as usize * 4 {
                CVPixelBufferUnlockBaseAddress(buffer, 0);
                return Err(failure(
                    "recording_buffer_failed",
                    "Invalid CoreVideo row layout",
                ));
            }
            for y in 0..self.height as usize {
                let row = std::slice::from_raw_parts_mut(base.add(y * stride), stride);
                for x in 0..self.width as usize {
                    let source = &pixels[(y * self.width as usize + x) * 4..][..4];
                    // Composite alpha against opaque black, avoiding hidden RGB in the encoder.
                    let alpha = u16::from(source[3]);
                    row[x * 4..x * 4 + 4].copy_from_slice(&[
                        (u16::from(source[2]) * alpha / 255) as u8,
                        (u16::from(source[1]) * alpha / 255) as u8,
                        (u16::from(source[0]) * alpha / 255) as u8,
                        255,
                    ]);
                }
            }
            CVPixelBufferUnlockBaseAddress(buffer, 0);
            let accepted: bool = msg_send![&self.adaptor, appendPixelBuffer: buffer, withPresentationTime: time(slot, self.fps)];
            if accepted {
                Ok(())
            } else {
                Err(failure(
                    "recording_writer_failed",
                    "H.264 frame append failed",
                ))
            }
        }
    }
    pub fn repeat_last(&mut self, slot: u64, control: &RequestControl) -> Result<(), EngineError> {
        if self.last_buffer.is_null() {
            return Err(failure(
                "recording_no_frames",
                "There is no privacy-validated frame to hold",
            ));
        }
        let deadline = Instant::now() + Duration::from_millis(500);
        while !unsafe { msg_send![&self.input, isReadyForMoreMediaData] } {
            control.check_before_dispatch()?;
            if Instant::now() >= deadline {
                return Err(failure(
                    "recording_backpressure",
                    "Encoder could not hold an idle timeline slot",
                ));
            }
            std::thread::sleep(Duration::from_millis(2));
        }
        control.check_before_dispatch()?;
        let accepted: bool = unsafe {
            msg_send![&self.adaptor,appendPixelBuffer:self.last_buffer,withPresentationTime:time(slot,self.fps)]
        };
        if !accepted {
            return Err(failure(
                "recording_writer_failed",
                "H.264 idle frame append failed",
            ));
        }
        Ok(())
    }
    pub fn finish(&mut self, slots: u64) -> Result<(), EngineError> {
        let (sender, receiver) = mpsc::sync_channel(1);
        let callback = RcBlock::new(move || {
            let _ = sender.try_send(());
        });
        unsafe {
            let _: () = msg_send![&self.writer, endSessionAtSourceTime: time(slots, self.fps)];
            let _: () = msg_send![&self.input, markAsFinished];
            let _: () = msg_send![&self.writer, finishWritingWithCompletionHandler: &*callback];
        }
        receiver.recv_timeout(Duration::from_secs(8)).map_err(|_| {
            failure(
                "recording_finish_timeout",
                "Finalization timed out; no video was published",
            )
        })?;
        let status: isize = unsafe { msg_send![&self.writer, status] };
        if status != 2 {
            return Err(failure(
                "recording_writer_failed",
                "AVAssetWriter failed to finalize",
            ));
        }
        self.finished = true;
        Ok(())
    }
}
impl Drop for Writer {
    fn drop(&mut self) {
        if !self.last_buffer.is_null() {
            unsafe {
                CVPixelBufferRelease(self.last_buffer);
            }
            self.last_buffer = std::ptr::null_mut();
        }
        if !self.finished {
            unsafe {
                let _: () = msg_send![&self.writer, cancelWriting];
            }
        }
    }
}
