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
    text_received: usize,
    state_bytes: usize,
    state_received: usize,
    state_count: usize,
    state_truncated: bool,
    diagnostic_bytes: usize,
    diagnostic_received: usize,
    diagnostic_truncated: bool,
    image_bytes: usize,
    images: usize,
    truncated: bool,
    named: std::collections::HashMap<String, usize>,
    named_source: std::collections::HashMap<String, usize>,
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
        self.diagnostic_received = self.diagnostic_received.saturating_add(text.len());
        let mut end = text
            .len()
            .min(TEXT_LIMIT.saturating_sub(self.diagnostic_bytes));
        while !text.is_char_boundary(end) {
            end -= 1;
        }
        if end > 0 {
            self.items.push(JsOutput::Text(text[..end].to_owned()));
            self.kinds.push(OutputKind::Diagnostic);
            self.diagnostic_bytes += end;
        }
        self.diagnostic_truncated |= end < text.len();
    }
    pub fn write(&mut self, text: String) {
        self.write_named(text, None);
    }

    pub fn write_named(&mut self, text: String, id: Option<String>) {
        self.write_named_counted(text, id, None);
    }

    pub fn write_named_counted(
        &mut self,
        text: String,
        id: Option<String>,
        source_bytes: Option<usize>,
    ) {
        let source_bytes = source_bytes.unwrap_or(text.len()).max(text.len());
        let previous = id.as_ref().and_then(|id| self.named.get(id).copied());
        if let Some(id) = &id
            && previous.is_some()
        {
            self.text_received = self
                .text_received
                .saturating_sub(self.named_source.get(id).copied().unwrap_or(0));
        }
        self.text_received = self.text_received.saturating_add(source_bytes);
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
                if let Some(id) = &id {
                    self.named.insert(id.clone(), self.items.len());
                }
                self.items.push(value);
                self.kinds.push(OutputKind::User);
            }
            self.text_bytes += end;
        } else if let Some(index) = previous {
            self.items[index] = JsOutput::Text(String::new());
        }
        if let Some(id) = id
            && self.named.contains_key(&id)
        {
            self.named_source.insert(id, source_bytes);
        }
        self.truncated |= end < source_bytes;
    }

    pub fn state_counted(&mut self, text: String, source_bytes: Option<usize>) {
        let source_bytes = source_bytes.unwrap_or(text.len()).max(text.len());
        self.state_received = self.state_received.saturating_add(source_bytes);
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
        self.state_truncated |= end < source_bytes;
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
            self.diagnostic_received = self.diagnostic_received.saturating_add(notice.len());
            self.items.insert(0, JsOutput::Text(notice));
            self.kinds.insert(0, OutputKind::Diagnostic);
        }
        self.state_truncated = false;
        self.state_received = 0;
        if guide {
            self.diagnostic("[The cua API guide is withheld from failed cells; it comes with the next successful cua.getApp() or cua.getState(), or call cua.rewriteDocumentation().]".to_owned());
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

    pub fn guide_bytes(&self) -> usize {
        self.items
            .iter()
            .zip(&self.kinds)
            .filter_map(|(item, kind)| match (item, kind) {
                (JsOutput::Text(text), OutputKind::Guide) => Some(text.len()),
                _ => None,
            })
            .sum()
    }

    pub fn take(&mut self) -> (Vec<JsOutput>, Vec<usize>) {
        let mut items = Vec::new();
        let mut protected = Vec::new();
        let total = self
            .text_received
            .saturating_add(self.state_received)
            .saturating_add(self.diagnostic_received);
        let stored = self
            .items
            .iter()
            .zip(&self.kinds)
            .filter_map(|(item, kind)| match item {
                JsOutput::Text(text) if *kind != OutputKind::Guide => Some(text.len()),
                _ => None,
            })
            .sum::<usize>();
        let truncated = self.truncated
            || self.state_truncated
            || self.diagnostic_truncated
            || stored > TEXT_LIMIT;
        let marker = if truncated {
            let digits = total.to_string();
            let count = digits
                .as_bytes()
                .rchunks(3)
                .rev()
                .map(|chunk| std::str::from_utf8(chunk).expect("decimal ASCII"))
                .collect::<Vec<_>>()
                .join(",");
            Some(format!(
                "[output truncated: {count} bytes of text, the first 24,576 shown. Write a summary or a slice.]"
            ))
        } else {
            None
        };
        let available = TEXT_LIMIT.saturating_sub(marker.as_ref().map_or(0, String::len));
        let diagnostics = self
            .items
            .iter()
            .zip(&self.kinds)
            .filter_map(|(item, kind)| match (item, kind) {
                (JsOutput::Text(text), OutputKind::Diagnostic) => Some(text.len()),
                _ => None,
            })
            .sum::<usize>();
        let mut diagnostic_left = diagnostics.min(available);
        let mut left = available.saturating_sub(diagnostic_left);
        for (item, kind) in std::mem::take(&mut self.items)
            .into_iter()
            .zip(std::mem::take(&mut self.kinds))
        {
            match item {
                JsOutput::Text(text) if kind != OutputKind::Guide => {
                    let budget = if kind == OutputKind::Diagnostic {
                        &mut diagnostic_left
                    } else {
                        &mut left
                    };
                    let mut end = text.len().min(*budget);
                    while !text.is_char_boundary(end) {
                        end -= 1;
                    }
                    if end > 0 {
                        if kind == OutputKind::Diagnostic {
                            protected.push(items.len());
                        }
                        items.push(JsOutput::Text(text[..end].to_owned()));
                        *budget -= end;
                    }
                }
                item => {
                    if kind == OutputKind::Guide {
                        protected.push(items.len());
                    }
                    items.push(item);
                }
            }
        }
        if let Some(marker) = marker {
            protected.push(items.len());
            items.push(JsOutput::Text(marker));
        }
        *self = Self::default();
        (items, protected)
    }
}
