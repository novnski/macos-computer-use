//! Reserve diagnostics before ordinary cell text; image and guide budgets stay independent.
use base64::{Engine as _, engine::general_purpose::STANDARD};
use mcu_js::{JsOutput, TEXT_LIMIT};
use rmcp::model::ContentBlock;
use std::collections::HashSet;

const SHORTENED: &str =
    "[additional output shortened to preserve diagnostics and delivery details]";

fn clip(text: &mut String, bytes: usize) -> usize {
    let mut end = text.len().min(bytes);
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    text.truncate(end);
    end
}

pub fn content(
    output: Vec<JsOutput>,
    protected_indices: Vec<usize>,
    guide_bytes: usize,
    mut prefix: Vec<String>,
    mut suffix: Vec<String>,
) -> Vec<ContentBlock> {
    let protected: HashSet<_> = protected_indices.into_iter().collect();
    let mut guide_left = guide_bytes;
    let guides = output
        .iter()
        .enumerate()
        .map(|(index, item)| {
            if let JsOutput::Text(text) = item
                && protected.contains(&index)
                && text == super::native_documentation::DOCUMENTATION
                && text.len() <= guide_left
            {
                guide_left -= text.len();
                true
            } else {
                false
            }
        })
        .collect::<Vec<_>>();
    // Server suffixes are bounded by the runtime's exception/effect limits. Keep the most
    // useful final delivery guidance even if a future producer exceeds those bounds.
    let mut critical_left = TEXT_LIMIT;
    for text in suffix.iter_mut().rev() {
        let bytes = clip(text, critical_left);
        critical_left -= bytes;
    }
    for text in &mut prefix {
        let bytes = clip(text, critical_left);
        critical_left -= bytes;
    }
    let diagnostics = output
        .iter()
        .enumerate()
        .filter_map(|(index, item)| match item {
            JsOutput::Text(text) if protected.contains(&index) && !guides[index] => {
                Some(text.len())
            }
            _ => None,
        })
        .sum::<usize>();
    let ordinary = output
        .iter()
        .enumerate()
        .filter_map(|(index, item)| match item {
            JsOutput::Text(text) if !protected.contains(&index) => Some(text.len()),
            _ => None,
        })
        .sum::<usize>();
    let shortened = diagnostics.saturating_add(ordinary) > critical_left;
    let note_bytes = if shortened && critical_left >= SHORTENED.len() {
        SHORTENED.len()
    } else {
        0
    };
    let mut diagnostic_left = diagnostics.min(critical_left.saturating_sub(note_bytes));
    let mut ordinary_left = critical_left
        .saturating_sub(note_bytes)
        .saturating_sub(diagnostic_left);
    let mut result = prefix
        .into_iter()
        .filter(|text| !text.is_empty())
        .map(ContentBlock::text)
        .collect::<Vec<_>>();
    for (index, item) in output.into_iter().enumerate() {
        match item {
            JsOutput::Image(image) => result.push(ContentBlock::image(
                STANDARD.encode(image.bytes),
                image.mime_type,
            )),
            JsOutput::Text(mut text) => {
                if !guides[index] {
                    let left = if protected.contains(&index) {
                        &mut diagnostic_left
                    } else {
                        &mut ordinary_left
                    };
                    *left -= clip(&mut text, *left);
                }
                if !text.is_empty() {
                    result.push(ContentBlock::text(text));
                }
            }
        }
    }
    if note_bytes > 0 {
        result.push(ContentBlock::text(SHORTENED));
    }
    result.extend(
        suffix
            .into_iter()
            .filter(|text| !text.is_empty())
            .map(ContentBlock::text),
    );
    result
}
