use std::io::Cursor;

use crate::{JsError, TEXT_LIMIT};

pub const IMAGE_BYTES_LIMIT: usize = 16 * 1024 * 1024;
const IMAGE_TOTAL_LIMIT: usize = 64 * 1024 * 1024;
const DECODE_LIMIT: usize = 256 * 1024 * 1024;

#[derive(Clone)]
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
    let invalid = || JsError::new("invalid_image", "expected a valid, bounded PNG");
    if bytes.is_empty() || bytes.len() > IMAGE_BYTES_LIMIT {
        return Err(invalid());
    }
    let mut decoder = png::Decoder::new(Cursor::new(bytes));
    decoder.set_limits(png::Limits {
        bytes: DECODE_LIMIT,
    });
    let mut reader = decoder.read_info().map_err(|_| invalid())?;
    let (width, height) = (reader.info().width, reader.info().height);
    if width == 0 || height == 0 {
        return Err(invalid());
    }
    // Retained validator bounds include one filter byte per row, including tiny tall PNGs.
    // Arithmetic precedes row traversal and never allocates based on an unchecked dimension.
    let passes: &[(u64, u64, u64, u64)] = if reader.info().interlaced {
        &[
            (0, 0, 8, 8),
            (4, 0, 8, 8),
            (0, 4, 4, 8),
            (2, 0, 4, 4),
            (0, 2, 2, 4),
            (1, 0, 2, 2),
            (0, 1, 1, 2),
        ]
    } else {
        &[(0, 0, 1, 1)]
    };
    let bits = reader.info().bits_per_pixel() as u64;
    let raw = passes
        .iter()
        .map(|&(x, y, dx, dy)| {
            let columns = u64::from(width).saturating_sub(x).div_ceil(dx);
            let rows = u64::from(height).saturating_sub(y).div_ceil(dy);
            if columns == 0 || rows == 0 {
                0
            } else {
                (1 + (columns * bits).div_ceil(8)) * rows
            }
        })
        .sum::<u64>();
    if raw > DECODE_LIMIT as u64 {
        return Err(JsError::new("invalid_image", "PNG is too large to verify"));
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
    named: std::collections::HashMap<String, usize>,
}

impl Output {
    pub fn write(&mut self, text: String) {
        self.write_named(text, None);
    }

    pub fn write_named(&mut self, text: String, id: Option<String>) {
        let previous = id.as_ref().and_then(|id| self.named.get(id).copied());
        if let Some(index) = previous
            && let JsOutput::Text(old) = &self.items[index]
        {
            self.text_bytes = self.text_bytes.saturating_sub(old.len());
        }
        let mut end = text.len().min(TEXT_LIMIT.saturating_sub(self.text_bytes));
        while !text.is_char_boundary(end) {
            end -= 1;
        }
        if end > 0 {
            let value = JsOutput::Text(text[..end].to_owned());
            if let Some(index) = previous {
                self.items[index] = value;
            } else {
                if let Some(id) = id {
                    self.named.insert(id, self.items.len());
                }
                self.items.push(value);
            }
            self.text_bytes += end;
        } else if let Some(index) = previous {
            self.items[index] = JsOutput::Text(String::new());
        }
        self.truncated |= end < text.len();
    }

    pub fn image(&mut self, image: JsImage) -> Result<(), JsError> {
        if self.images >= 4
            || self.image_bytes.saturating_add(image.bytes.len()) > IMAGE_TOTAL_LIMIT
        {
            return Err(JsError::new(
                "output_limit",
                "at most four images and 64 MiB of image bytes per cell",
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
