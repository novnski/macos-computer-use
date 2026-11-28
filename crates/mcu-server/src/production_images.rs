//! Convert engine-owned action/sequence screenshots before the JSON bridge sees bytes.
use base64::{Engine as _, engine::general_purpose::STANDARD};
use serde_json::{Value, json};
use std::sync::Arc;

pub(super) struct NativeImage {
    pub bytes: Arc<[u8]>,
    pub mime_type: &'static str,
    pub metadata: Value,
    pub provenance: Option<Arc<NativeArtifactProvenance>>,
}

impl NativeImage {
    pub(super) fn validate(&self) -> Result<(), ImageOutputError> {
        if let Some(provenance) = &self.provenance {
            provenance.validate()?;
        }
        Ok(())
    }
}

#[derive(Debug)]
pub(super) struct ImageOutputError {
    pub code: &'static str,
    pub message: String,
}

impl ImageOutputError {
    pub(super) fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }
}

impl From<mcu_image::ImageError> for ImageOutputError {
    fn from(error: mcu_image::ImageError) -> Self {
        Self::new(error.code, error.message)
    }
}

pub(super) fn extract(data: &mut Value) -> Result<Vec<NativeImage>, ImageOutputError> {
    if contains_artifacts(data) {
        return Ok(Vec::new());
    }
    if let Some(object) = data.as_object_mut() {
        object.remove("__mcuNewElementIds");
    }
    if let Some(object) = data.as_object_mut()
        && let Some(scroll) = object.remove("axScroll").filter(|value| !value.is_null())
    {
        object.insert("scroll".into(), scroll);
    }
    let mut images = Vec::new();
    visit(data, &mut images, 0, 50, 64 * 1024 * 1024, &mut |_, _| {
        Err(ImageOutputError::new(
            "invalid_image",
            "artifact reader context is required",
        ))
    })?;
    Ok(images)
}

pub(super) fn extract_with(
    data: &mut Value,
    max_images: usize,
    max_bytes: usize,
    resolve: &mut dyn FnMut(
        mcu_engine::CaptureArtifact,
        Value,
    ) -> Result<NativeImage, ImageOutputError>,
) -> Result<Vec<NativeImage>, ImageOutputError> {
    if let Some(object) = data.as_object_mut() {
        object.remove("__mcuNewElementIds");
    }
    if let Some(object) = data.as_object_mut()
        && let Some(scroll) = object.remove("axScroll").filter(|value| !value.is_null())
    {
        object.insert("scroll".into(), scroll);
    }
    let mut images = Vec::new();
    let outcome = visit(data, &mut images, 0, max_images, max_bytes, resolve);
    if let Err(error) = outcome {
        strip_image_payloads(data);
        return Err(error);
    }
    Ok(images)
}

pub fn contains_artifacts(data: &Value) -> bool {
    contains_at(data, 0)
}
fn contains_at(data: &Value, depth: usize) -> bool {
    if depth > 64 {
        return true;
    }
    data.get("screenshot")
        .and_then(|image| image.get("artifact"))
        .is_some_and(|value| !value.is_null())
        || data
            .get("steps")
            .and_then(Value::as_array)
            .is_some_and(|steps| steps.iter().any(|step| contains_at(step, depth + 1)))
        || ["capture", "finalCapture"].into_iter().any(|key| {
            data.get(key)
                .is_some_and(|value| contains_at(value, depth + 1))
        })
}

pub fn strip_image_payloads(data: &mut Value) {
    strip_at(data, 0);
}
fn strip_at(data: &mut Value, depth: usize) {
    if depth > 64 {
        *data = json!({"imageOutputError":"nested image depth exceeded"});
        return;
    }
    if let Some(image) = data.get_mut("screenshot").and_then(Value::as_object_mut) {
        for key in [
            "artifact",
            "data",
            "png",
            "imageHandle",
            "imageIndex",
            "contentIndex",
        ] {
            image.remove(key);
        }
    }
    if let Some(steps) = data.get_mut("steps").and_then(Value::as_array_mut) {
        for step in steps {
            strip_at(step, depth + 1);
        }
    }
    for key in ["capture", "finalCapture"] {
        if let Some(value) = data.get_mut(key) {
            strip_at(value, depth + 1);
        }
    }
}

fn visit(
    data: &mut Value,
    images: &mut Vec<NativeImage>,
    depth: usize,
    max_images: usize,
    max_bytes: usize,
    resolve: &mut dyn FnMut(
        mcu_engine::CaptureArtifact,
        Value,
    ) -> Result<NativeImage, ImageOutputError>,
) -> Result<(), ImageOutputError> {
    if depth > 64 {
        return Err(ImageOutputError::new(
            "output_limit",
            "nested image result exceeded depth budget",
        ));
    }
    if let Some(image) = data.get_mut("screenshot").and_then(Value::as_object_mut) {
        let artifact = image.remove("artifact").filter(|value| !value.is_null());
        let encoded = image.remove("data");
        let raw = image.remove("png");
        let mut resolved = if let Some(artifact) = artifact {
            let has_body = [&encoded, &raw]
                .into_iter()
                .flatten()
                .any(|value| match value {
                    Value::String(value) => !value.is_empty(),
                    Value::Array(value) => !value.is_empty(),
                    Value::Null => false,
                    _ => true,
                });
            if has_body {
                return Err(ImageOutputError::new(
                    "invalid_image",
                    "capture artifact and inline body are mutually exclusive",
                ));
            }
            let artifact = serde_json::from_value(artifact).map_err(|_| {
                ImageOutputError::new("invalid_image", "malformed capture artifact descriptor")
            })?;
            let mut metadata = Value::Object(image.clone());
            for key in ["imageIndex", "contentIndex", "imageHandle"] {
                metadata.as_object_mut().unwrap().remove(key);
            }
            Some(resolve(artifact, metadata)?)
        } else {
            let bytes = match encoded.or(raw) {
                Some(Value::String(encoded)) => STANDARD.decode(encoded).map_err(|_| {
                    ImageOutputError::new("invalid_image", "invalid encoded action screenshot")
                })?,
                Some(Value::Array(bytes)) => bytes
                    .into_iter()
                    .map(|value| {
                        value
                            .as_u64()
                            .and_then(|value| u8::try_from(value).ok())
                            .ok_or_else(|| {
                                ImageOutputError::new(
                                    "invalid_image",
                                    "invalid action screenshot bytes",
                                )
                            })
                    })
                    .collect::<Result<Vec<_>, _>>()?,
                Some(Value::Null) | None => Vec::new(),
                _ => {
                    return Err(ImageOutputError::new(
                        "invalid_image",
                        "invalid action screenshot payload",
                    ));
                }
            };
            if bytes.is_empty() {
                None
            } else {
                let (_, _, mime) = mcu_image::image_dimensions(&bytes)?;
                Some(NativeImage {
                    bytes: bytes.into(),
                    mime_type: mime,
                    metadata: Value::Object(image.clone()),
                    provenance: None,
                })
            }
        };
        if let Some(mut resolved) = resolved.take() {
            if images.len() >= max_images
                || images
                    .iter()
                    .map(|image| image.bytes.len())
                    .sum::<usize>()
                    .saturating_add(resolved.bytes.len())
                    > max_bytes
            {
                return Err(ImageOutputError::new(
                    "output_limit",
                    format!(
                        "action images exceeded {max_images} images / {max_bytes} bytes; action must not be replayed"
                    ),
                ));
            }
            let (width, height, mime) = mcu_image::image_dimensions(&resolved.bytes)?;
            image.insert("mimeType".into(), json!(mime));
            image.insert("pixelWidth".into(), json!(width));
            image.insert("pixelHeight".into(), json!(height));
            image.insert("imageIndex".into(), json!(images.len()));
            resolved.metadata = Value::Object(image.clone());
            images.push(resolved);
        }
    }
    if let Some(steps) = data.get_mut("steps").and_then(Value::as_array_mut) {
        for step in steps {
            visit(step, images, depth + 1, max_images, max_bytes, resolve)?;
        }
    }
    if let Some(capture) = data.get_mut("capture") {
        visit(capture, images, depth + 1, max_images, max_bytes, resolve)?;
    }
    if let Some(final_capture) = data.get_mut("finalCapture") {
        visit(
            final_capture,
            images,
            depth + 1,
            max_images,
            max_bytes,
            resolve,
        )?;
    }
    Ok(())
}

/// Translate internal image ordinals only after the public content layout is known.
pub fn content_indices(data: &mut Value, positions: &[usize]) {
    if let Some(image) = data.get_mut("screenshot").and_then(Value::as_object_mut)
        && let Some(index) = image.get("imageIndex").and_then(Value::as_u64)
    {
        if let Ok(index) = usize::try_from(index)
            && let Some(position) = positions.get(index)
        {
            image.insert("contentIndex".into(), json!(position));
        } else {
            image.remove("contentIndex");
        }
    }
    if let Some(steps) = data.get_mut("steps").and_then(Value::as_array_mut) {
        for step in steps {
            content_indices(step, positions);
        }
    }
    for key in ["capture", "finalCapture"] {
        if let Some(capture) = data.get_mut(key) {
            content_indices(capture, positions);
        }
    }
}

include!("production_binary_image.inc.rs");
