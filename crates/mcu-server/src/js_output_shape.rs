//! One final text ceiling, including documentation and error/delivery notices.
use base64::{Engine as _, engine::general_purpose::STANDARD};
use mcu_js::{ExplicitObservation, JsOutput, ObservationExposure, TEXT_LIMIT};
use rmcp::model::ContentBlock;
use std::collections::HashSet;

const SHORTENED: &str =
    "[additional output shortened to preserve diagnostics and delivery details]";
const DOC_LIMIT: &str = "documentation_output_limit: documentation withheld to preserve delivery details; request one topic or recovery page in a fresh cell.";

#[derive(Clone, Debug)]
pub(super) struct JsPublication {
    pub observation_id: String,
    pub app_pid: i32,
    pub exposure: JsPublicationExposure,
    pub generation: u64,
    pub reset_cancellation: tokio_util::sync::CancellationToken,
}

#[derive(Clone, Copy, Debug)]
pub(super) enum JsPublicationExposure {
    ScriptAccepted,
    OutputContent(usize),
    OutputContents(usize, usize),
}

pub(super) struct PublicationInputs {
    pub observations: Vec<ExplicitObservation>,
    pub notice_reserved: bool,
    pub generation: u64,
    pub reset_cancellation: Option<tokio_util::sync::CancellationToken>,
}

fn clip(text: &mut String, bytes: usize) -> usize {
    let mut end = text.len().min(bytes);
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    text.truncate(end);
    end
}

pub(super) fn content(
    output: Vec<JsOutput>,
    protected_indices: Vec<usize>,
    mut prefix: Vec<String>,
    mut suffix: Vec<String>,
    publication: PublicationInputs,
) -> (Vec<ContentBlock>, Vec<JsPublication>) {
    let PublicationInputs {
        observations,
        notice_reserved,
        generation,
        reset_cancellation,
    } = publication;
    let mut retained = vec![None; output.len()];
    let protected: HashSet<_> = protected_indices.into_iter().collect();
    // Error and attempted-action delivery guidance is reserved before all cell output.
    let mut available = TEXT_LIMIT.saturating_sub(if notice_reserved {
        super::production_publication::PUBLICATION_NOTICE.len()
    } else {
        0
    });
    for text in suffix.iter_mut().rev() {
        available -= clip(text, available);
    }
    for text in &mut prefix {
        available -= clip(text, available);
    }
    let mut diagnostics = 0usize;
    let mut ordinary = 0usize;
    let mut documentation = 0usize;
    for (index, item) in output.iter().enumerate() {
        match item {
            JsOutput::Text(text) if protected.contains(&index) => diagnostics += text.len(),
            JsOutput::Text(text) => ordinary += text.len(),
            JsOutput::Documentation { text, .. } => documentation += text.len(),
            JsOutput::Image(_) => {}
        }
    }
    let shortened = diagnostics
        .saturating_add(ordinary)
        .saturating_add(documentation)
        > available;
    let short_bytes = if shortened {
        SHORTENED.len().min(available)
    } else {
        0
    };
    available -= short_bytes;
    let docs_withheld = documentation > available.saturating_sub(diagnostics);
    let doc_note_bytes = if docs_withheld {
        DOC_LIMIT.len().min(available)
    } else {
        0
    };
    available -= doc_note_bytes;
    let mut diagnostic_left = diagnostics.min(available);
    let mut doc_left = available.saturating_sub(diagnostic_left);
    let mut admitted = HashSet::new();
    for (index, item) in output.iter().enumerate() {
        if let JsOutput::Documentation { text, .. } = item
            && text.len() <= doc_left
        {
            doc_left -= text.len();
            admitted.insert(index);
        }
    }
    let mut ordinary_left = doc_left;
    let mut result = prefix
        .into_iter()
        .filter(|text| !text.is_empty())
        .map(ContentBlock::text)
        .collect::<Vec<_>>();
    for (index, item) in output.into_iter().enumerate() {
        match item {
            JsOutput::Image(image) => {
                retained[index] = Some(result.len());
                result.push(ContentBlock::image(
                    STANDARD.encode(image.bytes),
                    image.mime_type,
                ));
            }
            JsOutput::Documentation { text, .. } => {
                if admitted.contains(&index) {
                    result.push(ContentBlock::text(text));
                }
            }
            JsOutput::Text(mut text) => {
                let left = if protected.contains(&index) {
                    &mut diagnostic_left
                } else {
                    &mut ordinary_left
                };
                let original_bytes = text.len();
                *left -= clip(&mut text, *left);
                if !text.is_empty() {
                    if text.len() == original_bytes {
                        retained[index] = Some(result.len());
                    }
                    result.push(ContentBlock::text(text));
                }
            }
        }
    }
    if short_bytes > 0 {
        result.push(ContentBlock::text(&SHORTENED[..short_bytes]));
    }
    if doc_note_bytes > 0 {
        result.push(ContentBlock::text(&DOC_LIMIT[..doc_note_bytes]));
    }
    result.extend(
        suffix
            .into_iter()
            .filter(|text| !text.is_empty())
            .map(ContentBlock::text),
    );
    let publications = observations
        .into_iter()
        .filter_map(|candidate| {
            let exposure = match candidate.exposure {
                ObservationExposure::ScriptAccepted => JsPublicationExposure::ScriptAccepted,
                ObservationExposure::OutputItem(index) => {
                    JsPublicationExposure::OutputContent(retained.get(index).copied().flatten()?)
                }
                ObservationExposure::OutputPair(first, second) => {
                    JsPublicationExposure::OutputContents(
                        retained.get(first).copied().flatten()?,
                        retained.get(second).copied().flatten()?,
                    )
                }
                // Not a publication; the handler revokes candidates that publish nothing.
                ObservationExposure::Dropped => return None,
            };
            Some(JsPublication {
                observation_id: candidate.observation_id,
                app_pid: candidate.app_pid,
                exposure,
                generation,
                reset_cancellation: reset_cancellation.as_ref()?.clone(),
            })
        })
        .collect();
    (result, publications)
}
