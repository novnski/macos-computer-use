//! Convert engine-owned action/sequence screenshots before the JSON bridge sees bytes.
use base64::{Engine as _, engine::general_purpose::STANDARD};
use mcu_js::{JsError, JsImage};
use serde_json::{Value, json};

pub fn extract(data: &mut Value) -> Result<Vec<JsImage>, JsError> {
    extract_bounded(data, 50, 64 * 1024 * 1024)
}
pub fn extract_js(data: &mut Value) -> Result<Vec<JsImage>, JsError> {
    extract_bounded(data, 4, 16 * 1024 * 1024)
}
fn extract_bounded(
    data: &mut Value,
    max_images: usize,
    max_bytes: usize,
) -> Result<Vec<JsImage>, JsError> {
    // This engine-only hint is consumed by direct MCP presentation, never returned to JS.
    if let Some(object) = data.as_object_mut() {
        object.remove("__mcuNewElementIds");
    }
    if let Some(object) = data.as_object_mut()
        && let Some(scroll) = object.remove("axScroll").filter(|value| !value.is_null())
    {
        object.insert("scroll".into(), scroll);
    }
    let mut images = Vec::new();
    visit(data, &mut images, 0, max_images, max_bytes)?;
    Ok(images)
}

fn visit(
    data: &mut Value,
    images: &mut Vec<JsImage>,
    depth: usize,
    max_images: usize,
    max_bytes: usize,
) -> Result<(), JsError> {
    if depth > 64 {
        return Err(JsError::new(
            "output_limit",
            "nested image result exceeded depth budget",
        ));
    }
    if let Some(image) = data.get_mut("screenshot").and_then(Value::as_object_mut) {
        let encoded = image.remove("data");
        let raw = image.remove("png");
        let bytes = match encoded.or(raw) {
            Some(Value::String(encoded)) => STANDARD
                .decode(encoded)
                .map_err(|_| JsError::new("invalid_image", "invalid encoded action screenshot"))?,
            Some(Value::Array(bytes)) => bytes
                .into_iter()
                .map(|value| {
                    value
                        .as_u64()
                        .and_then(|value| u8::try_from(value).ok())
                        .ok_or_else(|| {
                            JsError::new("invalid_image", "invalid action screenshot bytes")
                        })
                })
                .collect::<Result<Vec<_>, _>>()?,
            Some(Value::Null) | None => Vec::new(),
            _ => {
                return Err(JsError::new(
                    "invalid_image",
                    "invalid action screenshot payload",
                ));
            }
        };
        if !bytes.is_empty() {
            let (width, height, mime) = mcu_js::image_dimensions(&bytes)?;
            if images.len() >= max_images
                || images.iter().map(|image| image.bytes.len()).sum::<usize>() + bytes.len()
                    > max_bytes
            {
                return Err(JsError::new(
                    "output_limit",
                    format!(
                        "action images exceeded {max_images} images / {max_bytes} bytes; action must not be replayed"
                    ),
                ));
            }
            image.insert("mimeType".into(), json!(mime));
            image.insert("pixelWidth".into(), json!(width));
            image.insert("pixelHeight".into(), json!(height));
            image.insert("imageIndex".into(), json!(images.len()));
            images.push(JsImage {
                bytes,
                mime_type: mime,
                metadata: Value::Object(image.clone()),
            });
        }
    }
    if let Some(steps) = data.get_mut("steps").and_then(Value::as_array_mut) {
        for step in steps {
            visit(step, images, depth + 1, max_images, max_bytes)?;
        }
    }
    if let Some(capture) = data.get_mut("capture") {
        visit(capture, images, depth + 1, max_images, max_bytes)?;
    }
    if let Some(final_capture) = data.get_mut("finalCapture") {
        visit(final_capture, images, depth + 1, max_images, max_bytes)?;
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

pub fn handles(data: &mut Value, tokens: &[String]) {
    if let Some(image) = data.get_mut("screenshot").and_then(Value::as_object_mut)
        && let Some(index) = image
            .remove("imageIndex")
            .and_then(|value| value.as_u64())
            .and_then(|value| usize::try_from(value).ok())
        && let Some(token) = tokens.get(index)
    {
        image.insert("imageHandle".into(), json!(token));
    }
    if let Some(capture) = data.get_mut("finalCapture") {
        handles(capture, tokens);
    }
    if let Some(capture) = data.get_mut("capture") {
        handles(capture, tokens);
    }
    if let Some(steps) = data.get_mut("steps").and_then(Value::as_array_mut) {
        for step in steps {
            handles(step, tokens);
        }
    }
}
