use std::io::Cursor;

use crate::{JsError, TEXT_LIMIT};

pub const IMAGE_BYTES_LIMIT: usize = 8 * 1024 * 1024;
const IMAGE_TOTAL_LIMIT: usize = 16 * 1024 * 1024;
const DECODE_LIMIT: usize = 64 * 1024 * 1024;

pub struct JsImage {
    pub bytes: Vec<u8>,
    pub mime_type: &'static str,
    pub metadata: serde_json::Value,
}

impl std::fmt::Debug for JsImage {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("JsImage")
            .field("bytes", &self.bytes.len())
            .field("mime_type", &self.mime_type)
            .finish_non_exhaustive()
    }
}

#[derive(Debug)]
pub enum JsOutput {
    Text(String),
    Image(JsImage),
}

pub fn png_dimensions(bytes: &[u8]) -> Result<(u32, u32), JsError> {
    let invalid = || {
        JsError::new(
            "invalid_image",
            "expected a valid, bounded, non-animated PNG",
        )
    };
    if bytes.is_empty() || bytes.len() > IMAGE_BYTES_LIMIT {
        return Err(invalid());
    }
    let mut decoder = png::Decoder::new(Cursor::new(bytes));
    decoder.set_limits(png::Limits {
        bytes: DECODE_LIMIT,
    });
    let mut reader = decoder.read_info().map_err(|_| invalid())?;
    let (width, height) = (reader.info().width, reader.info().height);
    if width == 0
        || height == 0
        || width > 8192
        || height > 8192
        || u64::from(width) * u64::from(height) > 16_777_216
        || reader.info().animation_control.is_some()
    {
        return Err(invalid());
    }
    reader
        .output_buffer_size()
        .filter(|length| *length <= DECODE_LIMIT)
        .ok_or_else(invalid)?;
    // Validate every decoded row/CRC without allocating another full RGBA frame.
    while reader.next_row().map_err(|_| invalid())?.is_some() {}
    reader.finish().map_err(|_| invalid())?;
    Ok((width, height))
}

#[derive(Default)]
pub(crate) struct Output {
    items: Vec<JsOutput>,
    text_bytes: usize,
    image_bytes: usize,
    images: usize,
    truncated: bool,
}

impl Output {
    pub fn write(&mut self, text: String) {
        let mut end = text.len().min(TEXT_LIMIT.saturating_sub(self.text_bytes));
        while !text.is_char_boundary(end) {
            end -= 1;
        }
        if end > 0 {
            self.items.push(JsOutput::Text(text[..end].to_owned()));
            self.text_bytes += end;
        }
        self.truncated |= end < text.len();
    }

    pub fn image(&mut self, image: JsImage) -> Result<(), JsError> {
        if self.images >= 4
            || self.image_bytes.saturating_add(image.bytes.len()) > IMAGE_TOTAL_LIMIT
        {
            return Err(JsError::new(
                "output_limit",
                "at most four PNG images and 16 MiB of image bytes per cell",
            ));
        }
        self.image_bytes += image.bytes.len();
        self.images += 1;
        self.items.push(JsOutput::Image(image));
        Ok(())
    }

    pub fn take(&mut self) -> Vec<JsOutput> {
        if self.truncated {
            self.items.push(JsOutput::Text(
                "[output truncated: first 24,576 bytes shown; write a summary or a slice]"
                    .to_owned(),
            ));
        }
        std::mem::take(self).items
    }
}
