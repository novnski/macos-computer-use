use std::io::Cursor;

use crate::{ExplicitObservation, JsError, ObservationExposure, TEXT_LIMIT};

pub const IMAGE_BYTES_LIMIT: usize = 16 * 1024 * 1024;
const IMAGE_TOTAL_LIMIT: usize = 64 * 1024 * 1024;
const DECODE_LIMIT: usize = 256 * 1024 * 1024;

pub trait JsImageProvenance: Send + Sync {
    fn validate(&self) -> Result<(), JsError>;
}

#[derive(Clone)]
pub struct JsImage {
    pub bytes: std::sync::Arc<[u8]>,
    pub provenance: Option<std::sync::Arc<dyn JsImageProvenance>>,
    pub mime_type: &'static str,
    pub metadata: serde_json::Value,
}

impl JsImage {
    pub fn validate(&self) -> Result<(), JsError> {
        if let Some(provenance) = &self.provenance {
            provenance.validate()?;
        }
        Ok(())
    }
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
    Documentation {
        text: String,
        topic: String,
        version: String,
    },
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
    observations: Vec<ExplicitObservation>,
    text_bytes: usize,
    text_received: usize,
    state_bytes: usize,
    state_received: usize,
    state_count: usize,
    state_truncated: bool,
    diagnostic_bytes: usize,
    diagnostic_received: usize,
    diagnostic_truncated: bool,
    guide_bytes: usize,
    guide_received: usize,
    documentation_limit: bool,
    image_bytes: usize,
    images: usize,
    unnamed_binary: bool,
    named: std::collections::HashMap<String, usize>,
    named_source: std::collections::HashMap<String, (usize, bool)>,
}
#[derive(Clone, Copy, PartialEq)]
enum OutputKind {
    User,
    State,
    Guide,
    Diagnostic,
}

// Inspect at most 20 KiB per user output, including outputs that do not fit in the cell.
// These are bounded heuristics, not a claim that the text actually contains image bytes.
fn looks_like_binary(text: &str) -> bool {
    let sample = &text.as_bytes()[..text.len().min(20_000)];
    if sample.len() < 2_000 {
        return false;
    }
    let (mut run, mut upper, mut lower, mut digit) = (0usize, false, false, false);
    for &byte in sample {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'+' | b'/') {
            run += 1;
            upper |= byte.is_ascii_uppercase();
            lower |= byte.is_ascii_lowercase();
            digit |= byte.is_ascii_digit();
            if run >= 4_000 && upper && lower && digit {
                return true;
            }
        } else {
            (run, upper, lower, digit) = (0, false, false, false);
        }
    }
    let (mut digits, mut numbers, mut after_comma) = (0usize, 0usize, false);
    for &byte in sample {
        if byte.is_ascii_digit() {
            if digits == 6 {
                numbers = 0;
            }
            digits = (digits + 1).min(6);
            after_comma = false;
        } else if byte == b',' && digits > 0 {
            numbers += 1;
            if numbers >= 1_000 {
                return true;
            }
            digits = 0;
            after_comma = true;
        } else if byte == b' ' && after_comma {
            after_comma = false;
        } else {
            (digits, numbers, after_comma) = (0, 0, false);
        }
    }
    false
}

impl Output {
    /// Written text, images or state reads. The session guide is not the cell's output: after
    /// js_reset it precedes the first cell, whose completion value must still be returned.
    pub fn has_explicit_output(&self) -> bool {
        self.kinds
            .iter()
            .any(|kind| matches!(kind, OutputKind::User | OutputKind::State))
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
        let binary = looks_like_binary(&text);
        let previous = id.as_ref().and_then(|id| self.named.get(id).copied());
        if let Some(id) = &id
            && previous.is_some()
        {
            self.text_received = self
                .text_received
                .saturating_sub(self.named_source.get(id).map_or(0, |(bytes, _)| *bytes));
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
        match id {
            Some(id) if self.named.contains_key(&id) => {
                self.named_source.insert(id, (source_bytes, binary));
            }
            _ => {
                // Do not grow the named-item map once the bounded output is already full.
                self.unnamed_binary |= binary;
            }
        }
    }

    pub fn state_counted(&mut self, text: String, source_bytes: Option<usize>) -> i32 {
        let source_bytes = source_bytes.unwrap_or(text.len()).max(text.len());
        self.state_received = self.state_received.saturating_add(source_bytes);
        self.state_count += 1;
        let mut end = text.len().min(TEXT_LIMIT.saturating_sub(self.state_bytes));
        while !text.is_char_boundary(end) {
            end -= 1;
        }
        let index = self.items.len();
        if end > 0 {
            self.items.push(JsOutput::Text(text[..end].to_owned()));
            self.kinds.push(OutputKind::State);
            self.state_bytes += end;
        }
        self.state_truncated |= end < source_bytes;
        if end > 0 && end == source_bytes {
            index as i32
        } else {
            -1
        }
    }

    pub fn observed_text(&mut self, text: String, source_bytes: Option<usize>) -> i32 {
        let bytes = source_bytes.unwrap_or(text.len()).max(text.len());
        let index = self.items.len();
        let before = self.text_bytes;
        self.write_named_counted(text, None, Some(bytes));
        if self.items.len() == index + 1 && self.text_bytes.saturating_sub(before) == bytes {
            index as i32
        } else {
            -1
        }
    }

    pub fn guide(&mut self, text: String, topic: String, version: String) -> bool {
        self.guide_received = self.guide_received.saturating_add(text.len());
        if text.is_empty()
            || text.len() > 16_000
            || self.guide_bytes.saturating_add(text.len()) > TEXT_LIMIT
            || topic.is_empty()
            || topic.len() > 64
            || !topic
                .bytes()
                .all(|byte| byte.is_ascii_lowercase() || byte == b'-')
            || version.len() != 64
            || !version.bytes().all(|byte| byte.is_ascii_hexdigit())
        {
            // Reserve an explicit signal even if ordinary diagnostics already filled their
            // storage budget and user code catches the emitter's exception.
            self.documentation_limit = true;
            return false;
        }
        self.guide_bytes += text.len();
        self.items.push(JsOutput::Documentation {
            text,
            topic,
            version,
        });
        self.kinds.push(OutputKind::Guide);
        true
    }

    pub fn finish(&mut self, failed: bool) {
        if !failed {
            return;
        }
        self.observations.clear();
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
        self.guide_bytes = 0;
        self.guide_received = 0;
        if guide {
            self.diagnostic("[The cua API guide is withheld from failed cells; compact bootstrap comes with the next successful CUA entry. Call cua.help() or cua.rewriteDocumentation() to recover explicitly.]".to_owned());
        }
    }

    pub fn image(&mut self, image: JsImage) -> Result<usize, JsError> {
        image.validate()?;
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
        let index = self.items.len();
        self.items.push(JsOutput::Image(image));
        self.kinds.push(OutputKind::User);
        Ok(index)
    }

    pub fn guide_bytes(&self) -> usize {
        self.items
            .iter()
            .zip(&self.kinds)
            .filter_map(|(item, kind)| match (item, kind) {
                (JsOutput::Documentation { text, .. }, OutputKind::Guide) => Some(text.len()),
                _ => None,
            })
            .sum()
    }

    pub fn take(&mut self) -> (Vec<JsOutput>, Vec<usize>, Vec<ExplicitObservation>) {
        let mut items = Vec::new();
        let mut protected = Vec::new();
        let mut retained = vec![None; self.items.len()];
        let total = self
            .text_received
            .saturating_add(self.state_received)
            .saturating_add(self.diagnostic_received)
            .saturating_add(self.guide_received);
        let stored = self
            .items
            .iter()
            .zip(&self.kinds)
            .filter_map(|(item, _)| match item {
                JsOutput::Text(text) | JsOutput::Documentation { text, .. } => Some(text.len()),
                _ => None,
            })
            .sum::<usize>();
        let truncated = self.text_received > self.text_bytes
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
            let binary =
                self.unnamed_binary || self.named_source.values().any(|(_, binary)| *binary);
            let hint = if binary {
                " It looks like image or binary data: screenshots are emitted as images, and app.getPixel(x, y) reads one pixel."
            } else {
                ""
            };
            Some(format!(
                "[output truncated: {count} bytes of text, the first 24,576 shown. Write a summary or a slice.{hint}]"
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
        const DOC_LIMIT: &str = "documentation_output_limit: documentation withheld to preserve diagnostics; request one topic or recovery page in a fresh cell.";
        let doc_notice =
            self.documentation_limit || self.guide_bytes > available.saturating_sub(diagnostics);
        let notice_bytes = if doc_notice {
            DOC_LIMIT.len().min(available)
        } else {
            0
        };
        let mut diagnostic_left = diagnostics.min(available.saturating_sub(notice_bytes));
        let mut guide_left = available
            .saturating_sub(notice_bytes)
            .saturating_sub(diagnostic_left);
        let mut admitted = std::collections::HashSet::new();
        for (index, item) in self.items.iter().enumerate() {
            if let JsOutput::Documentation { text, .. } = item
                && text.len() <= guide_left
            {
                guide_left -= text.len();
                admitted.insert(index);
            }
        }
        let mut left = guide_left;
        for (index, (item, kind)) in std::mem::take(&mut self.items)
            .into_iter()
            .zip(std::mem::take(&mut self.kinds))
            .enumerate()
        {
            match item {
                JsOutput::Text(text) => {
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
                        if end == text.len() {
                            retained[index] = Some(items.len());
                        }
                        items.push(JsOutput::Text(text[..end].to_owned()));
                        *budget -= end;
                    }
                }
                item @ JsOutput::Documentation { .. } => {
                    if admitted.contains(&index) {
                        protected.push(items.len());
                        items.push(item);
                    }
                }
                item @ JsOutput::Image(_) => {
                    retained[index] = Some(items.len());
                    items.push(item);
                }
            }
        }
        if notice_bytes > 0 {
            protected.push(items.len());
            items.push(JsOutput::Text(DOC_LIMIT[..notice_bytes].to_owned()));
        }
        if let Some(marker) = marker {
            protected.push(items.len());
            items.push(JsOutput::Text(marker));
        }
        // A witness removed by the final text budget leaves its candidate Dropped, never absent.
        let kept = |index: usize| retained.get(index).copied().flatten();
        let observations = std::mem::take(&mut self.observations)
            .into_iter()
            .map(|mut candidate| {
                candidate.exposure = match candidate.exposure {
                    ObservationExposure::OutputItem(index) => kept(index).map_or(
                        ObservationExposure::Dropped,
                        ObservationExposure::OutputItem,
                    ),
                    ObservationExposure::OutputPair(first, second) => {
                        match (kept(first), kept(second)) {
                            (Some(first), Some(second)) => {
                                ObservationExposure::OutputPair(first, second)
                            }
                            _ => ObservationExposure::Dropped,
                        }
                    }
                    exposure => exposure,
                };
                candidate
            })
            .collect();
        *self = Self::default();
        (items, protected, observations)
    }
}

include!("output_publication.inc.rs");
