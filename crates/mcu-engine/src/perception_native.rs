//! Public ImageIO and Vision interfaces. No subprocess, network, model download or Swift worker.
use crate::perception::error;
use crate::{ElementFrame, EngineError, ImageOptions, MarksResult, RequestControl};
use core_foundation::{
    base::{CFType, TCFType},
    data::CFData,
    dictionary::CFDictionary,
    number::CFNumber,
    string::CFString,
};
use core_graphics::{
    color_space::CGColorSpace,
    context::CGContext,
    data_provider::CGDataProvider,
    geometry::{CGPoint, CGRect, CGSize},
    image::CGImage,
};
use foreign_types::ForeignType;
use std::{ffi::c_void, sync::Arc, time::Instant};

#[link(name = "ImageIO", kind = "framework")]
unsafe extern "C" {
    fn CGImageSourceCreateWithData(data: *const c_void, options: *const c_void) -> *const c_void;
    fn CGImageSourceCreateImageAtIndex(
        source: *const c_void,
        index: usize,
        options: *const c_void,
    ) -> *mut core_graphics::sys::CGImage;
    fn CGImageDestinationCreateWithData(
        data: *mut c_void,
        kind: *const c_void,
        count: usize,
        options: *const c_void,
    ) -> *const c_void;
    fn CGImageDestinationAddImage(
        destination: *const c_void,
        image: core_graphics::sys::CGImageRef,
        properties: *const c_void,
    );
    fn CGImageDestinationFinalize(destination: *const c_void) -> bool;
    static kCGImageDestinationLossyCompressionQuality: *const c_void;
}
pub(crate) struct Encoded {
    pub data: Vec<u8>,
    pub mime_type: String,
    pub width: u32,
    pub height: u32,
}
fn image(png: &[u8], width: u32, height: u32) -> Result<CGImage, EngineError> {
    let data = CFData::from_buffer(png);
    // SAFETY: ImageIO retains its input during decoding; create-rule objects are RAII-owned.
    unsafe {
        let source = CGImageSourceCreateWithData(data.as_CFTypeRef(), std::ptr::null());
        if source.is_null() {
            return Err(error(
                "capture_decode_failed",
                "Could not decode masked capture",
            ));
        }
        let source = CFType::wrap_under_create_rule(source);
        let ptr = CGImageSourceCreateImageAtIndex(source.as_CFTypeRef(), 0, std::ptr::null());
        if ptr.is_null() {
            return Err(error(
                "capture_decode_failed",
                "Masked capture has no image",
            ));
        }
        let image = CGImage::from_ptr(ptr);
        if image.width() != width as usize
            || image.height() != height as usize
            || width == 0
            || height == 0
            || u64::from(width) * u64::from(height) > 32_000_000
        {
            return Err(error(
                "capture_decode_failed",
                "Masked image geometry changed",
            ));
        }
        Ok(image)
    }
}
fn rect(value: ElementFrame) -> CGRect {
    CGRect::new(
        &CGPoint::new(value.x, value.y),
        &CGSize::new(value.width, value.height),
    )
}
fn crop_image(image: &CGImage, crop: ElementFrame) -> Result<CGImage, EngineError> {
    image
        .cropped(rect(crop))
        .ok_or_else(|| error("invalid_region", "Image crop failed"))
}
fn raw_image(width: u32, height: u32, rgba: Vec<u8>) -> CGImage {
    let provider = CGDataProvider::from_buffer(Arc::new(rgba));
    CGImage::new(
        width as usize,
        height as usize,
        8,
        32,
        width as usize * 4,
        &CGColorSpace::create_device_rgb(),
        core_graphics::base::kCGImageAlphaPremultipliedLast
            | core_graphics::base::kCGBitmapByteOrder32Big,
        &provider,
        false,
        0,
    )
}
#[allow(clippy::too_many_arguments)]
pub(crate) fn encode(
    png: &[u8],
    width: u32,
    height: u32,
    crop: ElementFrame,
    options: &ImageOptions,
    marks: Option<&MarksResult>,
    bounds: ElementFrame,
    control: &RequestControl,
) -> Result<Encoded, EngineError> {
    control.check_before_dispatch()?;
    let source = image(png, width, height)?;
    let source = crop_image(&source, crop)?;
    let (out_width, out_height) = options.size(source.width() as u32, source.height() as u32);
    let mut context = CGContext::create_bitmap_context(
        None,
        out_width as usize,
        out_height as usize,
        8,
        out_width as usize * 4,
        &CGColorSpace::create_device_rgb(),
        core_graphics::base::kCGImageAlphaPremultipliedLast
            | core_graphics::base::kCGBitmapByteOrder32Big,
    );
    context.set_rgb_fill_color(1.0, 1.0, 1.0, 1.0);
    let output = CGRect::new(
        &CGPoint::new(0.0, 0.0),
        &CGSize::new(f64::from(out_width), f64::from(out_height)),
    );
    context.fill_rect(output);
    context.draw_image(output, &source);
    let mut rgba = context.data().to_vec();
    if let Some(marks) = marks {
        annotate(
            &mut rgba, out_width, out_height, marks, bounds, crop, width, height,
        );
    }
    control.check_before_dispatch()?;
    let data = if options.format == "jpeg" {
        jpeg(&raw_image(out_width, out_height, rgba), options.quality)?
    } else {
        let mut data = Vec::new();
        {
            let mut encoder = png::Encoder::new(&mut data, out_width, out_height);
            encoder.set_color(png::ColorType::Rgba);
            encoder.set_depth(png::BitDepth::Eight);
            let mut writer = encoder
                .write_header()
                .map_err(|_| error("capture_encode_failed", "PNG header failed"))?;
            writer
                .write_image_data(&rgba)
                .map_err(|_| error("capture_encode_failed", "PNG encoding failed"))?;
        }
        data
    };
    control.check_before_dispatch()?;
    if data.len() > 16 * 1024 * 1024 {
        return Err(error(
            "image_too_large",
            "Returned image exceeds 16 MiB; reduce image limits or use JPEG",
        ));
    }
    Ok(Encoded {
        data,
        mime_type: if options.format == "jpeg" {
            "image/jpeg"
        } else {
            "image/png"
        }
        .into(),
        width: out_width,
        height: out_height,
    })
}
fn jpeg(image: &CGImage, quality: u8) -> Result<Vec<u8>, EngineError> {
    // SAFETY: mutable CFData is confined to this encoder; ImageIO references do not escape.
    unsafe {
        let data = core_foundation_sys::data::CFDataCreateMutable(std::ptr::null(), 0);
        if data.is_null() {
            return Err(error("capture_encode_failed", "JPEG buffer unavailable"));
        }
        let data = CFType::wrap_under_create_rule(data.cast());
        let kind = CFString::new("public.jpeg");
        let destination = CGImageDestinationCreateWithData(
            data.as_CFTypeRef() as *mut c_void,
            kind.as_CFTypeRef(),
            1,
            std::ptr::null(),
        );
        if destination.is_null() {
            return Err(error("capture_encode_failed", "JPEG encoder unavailable"));
        }
        let destination = CFType::wrap_under_create_rule(destination);
        let key = CFString::wrap_under_get_rule(kCGImageDestinationLossyCompressionQuality.cast());
        let properties =
            CFDictionary::from_CFType_pairs(&[(key, CFNumber::from(f64::from(quality) / 100.0))]);
        CGImageDestinationAddImage(
            destination.as_CFTypeRef(),
            image.as_ptr(),
            properties.as_CFTypeRef(),
        );
        if !CGImageDestinationFinalize(destination.as_CFTypeRef()) {
            return Err(error("capture_encode_failed", "JPEG encoding failed"));
        }
        let data = CFData::wrap_under_get_rule(data.as_CFTypeRef().cast());
        Ok(data.bytes().to_vec())
    }
}
// Compact numbered badges are rasterized directly; no font availability or hidden text API.
#[allow(clippy::too_many_arguments)]
fn annotate(
    rgba: &mut [u8],
    width: u32,
    height: u32,
    marks: &MarksResult,
    bounds: ElementFrame,
    crop: ElementFrame,
    source_width: u32,
    source_height: u32,
) {
    const DIGITS: [[u8; 5]; 10] = [
        [7, 5, 5, 5, 7],
        [2, 6, 2, 2, 7],
        [7, 1, 7, 4, 7],
        [7, 1, 7, 1, 7],
        [5, 5, 7, 1, 1],
        [7, 4, 7, 1, 7],
        [7, 4, 7, 5, 7],
        [7, 1, 1, 1, 1],
        [7, 5, 7, 5, 7],
        [7, 5, 7, 1, 7],
    ];
    let sx = f64::from(source_width) / bounds.width * f64::from(width) / crop.width;
    let sy = f64::from(source_height) / bounds.height * f64::from(height) / crop.height;
    let pixel = |rgba: &mut [u8], x: i32, y: i32, color: [u8; 4]| {
        if x >= 0 && y >= 0 && (x as u32) < width && (y as u32) < height {
            let at = (y as usize * width as usize + x as usize) * 4;
            rgba[at..at + 4].copy_from_slice(&color);
        }
    };
    for (index, mark) in marks.marks.iter().enumerate() {
        let left = ((mark.bounds.x - bounds.x) * sx - crop.x * f64::from(width) / crop.width)
            .round() as i32;
        let top = ((mark.bounds.y - bounds.y) * sy - crop.y * f64::from(height) / crop.height)
            .round() as i32;
        let right = (left as f64 + mark.bounds.width * sx).round() as i32;
        let bottom = (top as f64 + mark.bounds.height * sy).round() as i32;
        let red = [219, 28, 51, 255];
        for x in left.max(0)..right.min(width as i32) {
            pixel(rgba, x, top, red);
            pixel(rgba, x, bottom - 1, red);
        }
        for y in top.max(0)..bottom.min(height as i32) {
            pixel(rgba, left, y, red);
            pixel(rgba, right - 1, y, red);
        }
        let label = (index + 1).to_string();
        let y = top.max(0);
        let x = left.max(0);
        for yy in 0..14 {
            for xx in 0..(label.len() as i32 * 8 + 4) {
                pixel(rgba, x + xx, y + yy, red);
            }
        }
        for (digit, ch) in label.bytes().enumerate() {
            for (row, bits) in DIGITS[(ch - b'0') as usize].iter().enumerate() {
                for col in 0..3 {
                    if bits & (1 << (2 - col)) != 0 {
                        for dy in 0..2 {
                            for dx in 0..2 {
                                pixel(
                                    rgba,
                                    x + 2 + digit as i32 * 8 + col * 2 + dx,
                                    y + 2 + row as i32 * 2 + dy,
                                    [255, 255, 255, 255],
                                );
                            }
                        }
                    }
                }
            }
        }
    }
}

include!("perception_vision.inc.rs");
include!("perception_marks.inc.rs");
include!("perception_mark_fusion.inc.rs");
include!("perception_document_grid.inc.rs");
include!("perception_document.inc.rs");

pub(crate) fn has_jobs() -> bool {
    VISION_JOBS.load(Ordering::Acquire) > 0
}
