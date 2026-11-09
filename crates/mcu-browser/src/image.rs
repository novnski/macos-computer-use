use crate::BrowserError;
use base64::{Engine as _, engine::general_purpose::STANDARD};
use serde_json::Value;
use std::io::Cursor;

pub struct BrowserImage {
    pub png: Vec<u8>,
    pub provenance: Option<crate::BrowserImageProvenance>,
    pub width: u32,
    pub height: u32,
    pub redactions: usize,
}

pub(crate) fn redact(value: Value) -> Result<BrowserImage, BrowserError> {
    let error = || BrowserError::Operation {
        code: "capture_privacy_incomplete".into(),
        uncertain: false,
    };
    let data = value["data"]
        .as_str()
        .filter(|data| data.len() <= 12 * 1024 * 1024)
        .ok_or_else(error)?;
    let bytes = STANDARD.decode(data).map_err(|_| error())?;
    if bytes.len() > 8 * 1024 * 1024 {
        return Err(error());
    }
    let width = value["width"]
        .as_f64()
        .filter(|v| v.is_finite() && *v > 0.0)
        .ok_or_else(error)?;
    let height = value["height"]
        .as_f64()
        .filter(|v| v.is_finite() && *v > 0.0)
        .ok_or_else(error)?;
    let ratio = value["pixelRatio"]
        .as_f64()
        .filter(|v| v.is_finite() && *v > 0.0 && *v <= 8.0)
        .ok_or_else(error)?;
    let masks = value["masks"]
        .as_array()
        .filter(|masks| masks.len() <= 5000)
        .ok_or_else(error)?;
    let mut decoder = png::Decoder::new(Cursor::new(&bytes));
    decoder.set_limits(png::Limits {
        bytes: 64 * 1024 * 1024,
    });
    decoder.set_transformations(png::Transformations::EXPAND | png::Transformations::STRIP_16);
    let mut reader = decoder.read_info().map_err(|_| error())?;
    let pixel_width = reader.info().width;
    let pixel_height = reader.info().height;
    if pixel_width == 0
        || pixel_height == 0
        || pixel_width > 8192
        || pixel_height > 8192
        || u64::from(pixel_width) * u64::from(pixel_height) > 16_777_216
    {
        return Err(error());
    }
    if (f64::from(pixel_width) - width * ratio).abs() > 1.0
        || (f64::from(pixel_height) - height * ratio).abs() > 1.0
    {
        return Err(BrowserError::Operation {
            code: format!(
                "capture_dimensions_{}x{}_expected_{}x{}",
                pixel_width,
                pixel_height,
                (width * ratio).round() as u32,
                (height * ratio).round() as u32
            ),
            uncertain: false,
        });
    }
    let mut pixels = vec![
        0;
        reader
            .output_buffer_size()
            .filter(|size| *size <= 64 * 1024 * 1024)
            .ok_or_else(error)?
    ];
    let info = reader.next_frame(&mut pixels).map_err(|_| error())?;
    reader.finish().map_err(|_| error())?;
    let channels = match info.color_type {
        png::ColorType::Grayscale => 1,
        png::ColorType::GrayscaleAlpha => 2,
        png::ColorType::Rgb => 3,
        png::ColorType::Rgba => 4,
        _ => return Err(error()),
    };
    if masks.is_empty() {
        return Ok(BrowserImage {
            png: bytes,
            provenance: None,
            width: pixel_width,
            height: pixel_height,
            redactions: 0,
        });
    }
    for mask in masks {
        let number = |key: &str| {
            mask[key]
                .as_f64()
                .filter(|v| v.is_finite())
                .ok_or_else(error)
        };
        let x = number("x")?;
        let y = number("y")?;
        let w = number("width")?;
        let h = number("height")?;
        if w < 0.0 || h < 0.0 {
            return Err(error());
        }
        let left = ((x - 2.0) * ratio)
            .floor()
            .max(0.0)
            .min(f64::from(pixel_width)) as usize;
        let top = ((y - 2.0) * ratio)
            .floor()
            .max(0.0)
            .min(f64::from(pixel_height)) as usize;
        let right = ((x + w + 2.0) * ratio)
            .ceil()
            .max(0.0)
            .min(f64::from(pixel_width)) as usize;
        let bottom = ((y + h + 2.0) * ratio)
            .ceil()
            .max(0.0)
            .min(f64::from(pixel_height)) as usize;
        for row in top..bottom {
            for col in left..right {
                let offset = (row * pixel_width as usize + col) * channels;
                let pixel = &mut pixels[offset..offset + channels];
                pixel.fill(0);
                if channels == 2 || channels == 4 {
                    pixel[channels - 1] = 255;
                }
            }
        }
    }
    let mut output = Vec::new();
    {
        let mut encoder = png::Encoder::new(&mut output, pixel_width, pixel_height);
        encoder.set_color(info.color_type);
        encoder.set_depth(png::BitDepth::Eight);
        let mut writer = encoder.write_header().map_err(|_| error())?;
        writer
            .write_image_data(&pixels[..info.buffer_size()])
            .map_err(|_| error())?;
        writer.finish().map_err(|_| error())?;
    }
    if output.len() > 8 * 1024 * 1024 {
        return Err(error());
    }
    Ok(BrowserImage {
        png: output,
        provenance: None,
        width: pixel_width,
        height: pixel_height,
        redactions: masks.len(),
    })
}
