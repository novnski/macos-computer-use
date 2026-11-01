use crate::BrowserError;
use base64::{Engine as _, engine::general_purpose::STANDARD};
use serde_json::{Value, json};
/// Compatibility with the earlier protocol-4 inline collector. Original bytes are never fetched twice.
pub(crate) fn save(
    mut value: Value,
    cancellation: tokio_util::sync::CancellationToken,
    deadline: std::time::Instant,
) -> Result<Value, BrowserError> {
    let chunks = value["chunks"]
        .as_array()
        .filter(|rows| rows.len() <= 512)
        .ok_or_else(crate::artifact::error)?;
    let mut bytes = Vec::new();
    for chunk in chunks {
        if cancellation.is_cancelled() || std::time::Instant::now() >= deadline {
            return Err(crate::artifact::error());
        }
        let chunk = chunk
            .as_str()
            .filter(|s| s.len() <= 400_000)
            .ok_or_else(crate::artifact::error)?;
        let decoded = STANDARD
            .decode(chunk)
            .map_err(|_| crate::artifact::error())?;
        if bytes.len() + decoded.len() > 64 * 1024 * 1024 {
            return Err(crate::artifact::error());
        }
        bytes.extend(decoded);
    }
    if value["bytes"].as_u64() != Some(bytes.len() as u64) {
        return Err(crate::artifact::error());
    }
    let name = value["filename"]
        .as_str()
        .unwrap_or("download")
        .chars()
        .filter(|c| !c.is_control() && !"/\\:".contains(*c))
        .take(180)
        .collect::<String>();
    let name = if name.is_empty() || name == "." || name == ".." {
        "download"
    } else {
        &name
    };
    let name = name.to_owned();
    value
        .as_object_mut()
        .ok_or_else(crate::artifact::error)?
        .remove("chunks");
    value["delivery"] = json!("delivered_unverified");
    crate::artifact::save_controlled("downloads", &name, &bytes, &value, &cancellation, deadline)
}
