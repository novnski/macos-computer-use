//! One final text ceiling, including documentation and error/delivery notices.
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
    pub image_failure_notice: Option<String>,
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
    shape: &super::production_shape::ResultShape,
    client: &str,
) -> (Vec<ContentBlock>, Vec<JsPublication>, bool) {
    let PublicationInputs {
        observations,
        notice_reserved,
        generation,
        reset_cancellation,
        image_failure_notice,
    } = publication;
    let mut retained = vec![None; output.len()];
    let mut image_failed = false;
    let mut prepared_images = std::collections::HashMap::new();
    for (index, item) in output.iter().enumerate() {
        if let JsOutput::Image(image) = item {
            match shape.binary_image(client, image, usize::MAX) {
                Ok(block) => {
                    prepared_images.insert(index, block);
                }
                Err(error) => {
                    image_failed = true;
                    let detail: String = error.message.chars().take(240).collect();
                    suffix.push(format!(
                        "{}: {detail}; preserve action outcomes and do not replay",
                        error.code
                    ));
                }
            }
        }
    }
    if image_failed && let Some(notice) = image_failure_notice {
        suffix.push(notice);
    }
    const LATE_IMAGE_FAILURE: &str = "image_output_failed: image receipt expired before delivery; preserve action outcomes and do not replay";
    let late_image_budget = prepared_images
        .len()
        .saturating_mul(LATE_IMAGE_FAILURE.len());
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
    available = available.saturating_sub(late_image_budget);
    let shortened = diagnostics
        .saturating_add(ordinary)
        .saturating_add(documentation)
        > available;
    let short_bytes = if shortened {
        SHORTENED.len().min(available)
    } else {
        0
    };
    available = available.saturating_sub(short_bytes);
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
            JsOutput::Image(_) => {
                if let Some(block) = prepared_images.remove(&index) {
                    if shape.bind_image_source(&block, result.len()).is_ok() {
                        retained[index] = Some(result.len());
                        result.push(block);
                    } else {
                        image_failed = true;
                        result.push(ContentBlock::text(LATE_IMAGE_FAILURE));
                    }
                }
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
    (result, publications, image_failed)
}
