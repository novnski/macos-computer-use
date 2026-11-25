// Shared native body resolver. Descriptor provenance never enters public JSON.
fn native_image_error(error: mcu_engine::EngineError) -> ImageOutputError {
    ImageOutputError::new(
        "image_output_failed",
        format!("{}: {}; do not replay the operation", error.code(), error),
    )
}

pub(super) struct NativeArtifactProvenance {
    engine: std::sync::Arc<dyn mcu_engine::EngineService>,
    artifact: mcu_engine::CaptureArtifact,
    session: String,
}

impl NativeArtifactProvenance {
    pub(super) fn validate(&self) -> Result<(), ImageOutputError> {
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
    Option<std::sync::Arc<NativeArtifactProvenance>>,
);

fn resolve_body(
    engine: std::sync::Arc<dyn mcu_engine::EngineService>,
    session: &str,
    bytes: Vec<u8>,
    artifact: Option<mcu_engine::CaptureArtifact>,
    metadata: &serde_json::Value,
    trace: mcu_protocol::TraceContext,
    control: mcu_engine::RequestControl,
) -> Result<ResolvedImageBody, ImageOutputError> {
    if artifact.is_some() == !bytes.is_empty() {
        return Err(ImageOutputError::new(
            "invalid_image",
            "native image must contain exactly one body representation",
        ));
    }
    let Some(artifact) = artifact else {
        return Ok((bytes.into(), None));
    };
    if &artifact.metadata != metadata {
        return Err(ImageOutputError::new(
            "invalid_image",
            "capture descriptor metadata mismatch",
        ));
    }
    let bytes = engine
        .read_capture_artifact(&artifact, trace, control)
        .map_err(native_image_error)?;
    if bytes.len() != artifact.byte_length {
        return Err(ImageOutputError::new(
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
) -> Result<NativeImage, ImageOutputError> {
    let bytes = std::mem::take(&mut image.data);
    let artifact = image.artifact.take();
    let mut metadata = serde_json::to_value(&image)
        .map_err(|error| ImageOutputError::new("invalid_image", error.to_string()))?;
    metadata.as_object_mut().unwrap().remove("data");
    metadata.as_object_mut().unwrap().remove("artifact");
    let (bytes, provenance) =
        resolve_body(engine, session, bytes, artifact, &metadata, trace, control)?;
    let mime_type = match image.mime_type.as_str() {
        "image/png" => "image/png",
        "image/jpeg" => "image/jpeg",
        _ => {
            return Err(ImageOutputError::new(
                "invalid_image",
                "unsupported native image MIME",
            ));
        }
    };
    if bytes.len() <= mcu_image::IMAGE_BYTES_LIMIT {
        let (width, height, decoded_mime) = mcu_image::image_dimensions(&bytes)?;
        if width != image.pixel_width || height != image.pixel_height || decoded_mime != mime_type {
            return Err(ImageOutputError::new(
                "invalid_image",
                "native image geometry or MIME mismatch",
            ));
        }
    } else if provenance.is_some() || bytes.len() > 32 * 1024 * 1024 {
        return Err(ImageOutputError::new(
            "invalid_image",
            "native image exceeds encoded byte budget",
        ));
    }
    if image.display_id.is_some() {
        metadata["windowId"] = serde_json::Value::Null;
    }
    Ok(NativeImage {
        bytes,
        mime_type,
        metadata,
        provenance,
    })
}

pub(super) fn resolve_descriptor_image(engine: std::sync::Arc<dyn mcu_engine::EngineService>, session: &str,
    artifact: mcu_engine::CaptureArtifact, metadata: serde_json::Value, trace: mcu_protocol::TraceContext, control: mcu_engine::RequestControl) -> Result<NativeImage, ImageOutputError> {
    let expected_width = artifact.pixel_width;
    let expected_height = artifact.pixel_height;
    let expected_mime = artifact.mime_type.clone();
    let (bytes, provenance) = resolve_body(engine, session, Vec::new(), Some(artifact), &metadata, trace, control)?;
    let (width, height, mime_type) = mcu_image::image_dimensions(&bytes)?;
    if width != expected_width || height != expected_height || mime_type != expected_mime {
        return Err(ImageOutputError::new("invalid_image", "artifact geometry or MIME mismatch"));
    }
    Ok(NativeImage { bytes, mime_type, metadata, provenance })
}
