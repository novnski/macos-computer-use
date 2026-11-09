// Shared native body resolver. Descriptor provenance never enters public JSON.
fn native_image_error(error: mcu_engine::EngineError) -> mcu_js::JsError {
    mcu_js::JsError::new(
        "image_output_failed",
        format!("{}: {}; do not replay the operation", error.code(), error),
    )
    .with_details(serde_json::json!({"nativeCode": error.code(), "replay": false}))
}

struct NativeArtifactProvenance {
    engine: std::sync::Arc<dyn mcu_engine::EngineService>,
    artifact: mcu_engine::CaptureArtifact,
    session: String,
}

impl mcu_js::JsImageProvenance for NativeArtifactProvenance {
    fn validate(&self) -> Result<(), mcu_js::JsError> {
        self.engine
            .validate_capture_artifact(
                &self.artifact,
                mcu_protocol::TraceContext::root(),
                mcu_engine::RequestControl::with_timeout_for_session(
                    std::time::Duration::from_secs(2),
                    self.session.clone(),
                ),
            )
            .map_err(native_image_error)
    }
}

type ResolvedImageBody = (
    std::sync::Arc<[u8]>,
    Option<std::sync::Arc<dyn mcu_js::JsImageProvenance>>,
);

fn resolve_body(
    engine: std::sync::Arc<dyn mcu_engine::EngineService>,
    session: &str,
    bytes: Vec<u8>,
    artifact: Option<mcu_engine::CaptureArtifact>,
    metadata: &serde_json::Value,
    trace: mcu_protocol::TraceContext,
    control: mcu_engine::RequestControl,
) -> Result<ResolvedImageBody, mcu_js::JsError> {
    if artifact.is_some() == !bytes.is_empty() {
        return Err(mcu_js::JsError::new(
            "invalid_image",
            "native image must contain exactly one body representation",
        ));
    }
    let Some(artifact) = artifact else {
        return Ok((bytes.into(), None));
    };
    if &artifact.metadata != metadata {
        return Err(mcu_js::JsError::new(
            "invalid_image",
            "capture descriptor metadata mismatch",
        ));
    }
    let bytes = engine
        .read_capture_artifact(&artifact, trace, control)
        .map_err(native_image_error)?;
    if bytes.len() != artifact.byte_length {
        return Err(mcu_js::JsError::new(
            "invalid_image",
            "capture descriptor length mismatch",
        ));
    }
    let provenance = NativeArtifactProvenance {
        engine,
        artifact,
        session: session.to_owned(),
    };
    Ok((bytes.into(), Some(std::sync::Arc::new(provenance))))
}

pub(super) fn resolve_perception_image(
    engine: std::sync::Arc<dyn mcu_engine::EngineService>,
    session: &str,
    mut image: mcu_engine::PerceptionImage,
    trace: mcu_protocol::TraceContext,
    control: mcu_engine::RequestControl,
) -> Result<mcu_js::JsImage, mcu_js::JsError> {
    let bytes = std::mem::take(&mut image.data);
    let artifact = image.artifact.take();
    let mut metadata = serde_json::to_value(&image)
        .map_err(|error| mcu_js::JsError::new("invalid_image", error.to_string()))?;
    metadata.as_object_mut().unwrap().remove("data");
    metadata.as_object_mut().unwrap().remove("artifact");
    let (bytes, provenance) =
        resolve_body(engine, session, bytes, artifact, &metadata, trace, control)?;
    let mime_type = match image.mime_type.as_str() {
        "image/png" => "image/png",
        "image/jpeg" => "image/jpeg",
        _ => {
            return Err(mcu_js::JsError::new(
                "invalid_image",
                "unsupported native image MIME",
            ));
        }
    };
    if bytes.len() <= mcu_js::IMAGE_BYTES_LIMIT {
        let (width, height, decoded_mime) = mcu_js::image_dimensions(&bytes)?;
        if width != image.pixel_width || height != image.pixel_height || decoded_mime != mime_type {
            return Err(mcu_js::JsError::new(
                "invalid_image",
                "native image geometry or MIME mismatch",
            ));
        }
    } else if provenance.is_some() || bytes.len() > 32 * 1024 * 1024 {
        return Err(mcu_js::JsError::new(
            "invalid_image",
            "native image exceeds encoded byte budget",
        ));
    }
    if image.display_id.is_some() {
        metadata["windowId"] = serde_json::Value::Null;
    }
    Ok(mcu_js::JsImage {
        bytes,
        mime_type,
        metadata,
        provenance,
    })
}

pub(super) fn resolve_capture_image(
    engine: std::sync::Arc<dyn mcu_engine::EngineService>,
    session: &str,
    mut capture: mcu_engine::ScreenCapture,
    trace: mcu_protocol::TraceContext,
    control: mcu_engine::RequestControl,
) -> Result<mcu_js::JsImage, mcu_js::JsError> {
    let bytes = std::mem::take(&mut capture.png);
    let artifact = capture.artifact.take();
    let mut metadata = serde_json::to_value(&capture)
        .map_err(|error| mcu_js::JsError::new("invalid_image", error.to_string()))?;
    metadata.as_object_mut().unwrap().remove("png");
    metadata.as_object_mut().unwrap().remove("artifact");
    let (bytes, provenance) =
        resolve_body(engine, session, bytes, artifact, &metadata, trace, control)?;
    let (width, height) = mcu_js::png_dimensions(&bytes)?;
    if width != capture.pixel_width || height != capture.pixel_height {
        return Err(mcu_js::JsError::new(
            "invalid_image",
            "capture geometry does not match its PNG",
        ));
    }
    Ok(mcu_js::JsImage {
        bytes,
        mime_type: "image/png",
        provenance,
        metadata: serde_json::json!({"windowId":capture.window_id,"pixelWidth":width,"pixelHeight":height,
            "frame":capture.frame,"redactions":capture.redactions,"captureEngine":capture.capture_engine,
            "coordinateInput":false}),
    })
}

pub(super) fn resolve_descriptor_image(engine: std::sync::Arc<dyn mcu_engine::EngineService>, session: &str,
    artifact: mcu_engine::CaptureArtifact, metadata: serde_json::Value, trace: mcu_protocol::TraceContext, control: mcu_engine::RequestControl) -> Result<mcu_js::JsImage, mcu_js::JsError> {
    let expected_width = artifact.pixel_width;
    let expected_height = artifact.pixel_height;
    let expected_mime = artifact.mime_type.clone();
    let (bytes, provenance) = resolve_body(engine, session, Vec::new(), Some(artifact), &metadata, trace, control)?;
    let (width, height, mime_type) = mcu_js::image_dimensions(&bytes)?;
    if width != expected_width || height != expected_height || mime_type != expected_mime {
        return Err(mcu_js::JsError::new("invalid_image", "artifact geometry or MIME mismatch"));
    }
    Ok(mcu_js::JsImage { bytes, mime_type, metadata, provenance })
}
