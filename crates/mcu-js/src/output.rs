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
    kinds: Vec<OutputKind>,
    text_bytes: usize,
    state_bytes: usize,
    state_count: usize,
    state_truncated: bool,
    image_bytes: usize,
    images: usize,
    truncated: bool,
    named: std::collections::HashMap<String, usize>,
}
#[derive(Clone, Copy, PartialEq)]
enum OutputKind {
    User,
    State,
    Guide,
    Diagnostic,
}

impl Output {
    pub fn has_explicit_output(&self) -> bool {
        self.kinds
            .iter()
            .any(|kind| *kind != OutputKind::Diagnostic)
    }

    pub fn diagnostic(&mut self, text: String) {
        let before = self.items.len();
        self.write(text);
        if self.items.len() > before {
            self.kinds[before] = OutputKind::Diagnostic;
        }
    }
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
                self.kinds.push(OutputKind::User);
            }
            self.text_bytes += end;
        } else if let Some(index) = previous {
            self.items[index] = JsOutput::Text(String::new());
        }
        self.truncated |= end < text.len();
    }

    pub fn state(&mut self, text: String) {
        self.state_count += 1;
        let mut end = text.len().min(TEXT_LIMIT.saturating_sub(self.state_bytes));
        while !text.is_char_boundary(end) {
            end -= 1;
        }
        if end > 0 {
            self.items.push(JsOutput::Text(text[..end].to_owned()));
            self.kinds.push(OutputKind::State);
            self.state_bytes += end;
        }
        self.state_truncated |= end < text.len();
    }

    pub fn guide(&mut self, text: String) {
        // The static guide is exempt from user text accounting, but repeated copies cannot
        // create an unbounded native allocation in an otherwise bounded JavaScript cell.
        if self.kinds.contains(&OutputKind::Guide) {
            return;
        }
        let mut end = text.len().min(64 * 1024);
        while !text.is_char_boundary(end) {
            end -= 1;
        }
        self.items.push(JsOutput::Text(text[..end].to_owned()));
        self.kinds.push(OutputKind::Guide);
    }

    pub fn finish(&mut self, failed: bool) {
        if !failed {
            return;
        }
        let guide = self.kinds.contains(&OutputKind::Guide);
        let items = std::mem::take(&mut self.items);
        let kinds = std::mem::take(&mut self.kinds);
        for (item, kind) in items.into_iter().zip(kinds) {
            if matches!(kind, OutputKind::User | OutputKind::Diagnostic) {
                self.items.push(item);
                self.kinds.push(kind);
            }
        }
        if self.state_count > 0 {
            let count = self.state_count;
            let notice = if count == 1 {
                "[The app state this cell read is left out of the failed result; read it again with app.getAXState() or macos_observe.]".to_owned()
            } else {
                format!(
                    "[{count} app states this cell read are left out of the failed result; read them again with app.getAXState() or macos_observe.]"
                )
            };
            self.items.insert(0, JsOutput::Text(notice));
            self.kinds.insert(0, OutputKind::User);
        }
        self.state_truncated = false;
        if guide {
            self.items.push(JsOutput::Text("[The cua API guide is withheld from failed cells; it comes with the next successful cua.getApp() or cua.getState(), or call cua.rewriteDocumentation().]".to_owned()));
            self.kinds.push(OutputKind::User);
        }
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
        self.kinds.push(OutputKind::User);
        Ok(())
    }

    pub fn take(&mut self) -> Vec<JsOutput> {
        let mut left = TEXT_LIMIT;
        let mut items = Vec::new();
        let mut truncated = self.truncated || self.state_truncated;
        for (item, kind) in std::mem::take(&mut self.items)
            .into_iter()
            .zip(std::mem::take(&mut self.kinds))
        {
            match item {
                JsOutput::Text(text) if kind != OutputKind::Guide => {
                    let mut end = text.len().min(left);
                    while !text.is_char_boundary(end) {
                        end -= 1;
                    }
                    if end > 0 {
                        items.push(JsOutput::Text(text[..end].to_owned()));
                        left -= end;
                    }
                    truncated |= end < text.len();
                }
                item => items.push(item),
            }
        }
        if truncated {
            items.push(JsOutput::Text(
                "[output truncated: first 24,576 bytes shown; write a summary or a slice]"
                    .to_owned(),
            ));
        }
        *self = Self::default();
        items
    }
}
