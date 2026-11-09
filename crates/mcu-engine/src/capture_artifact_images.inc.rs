#[derive(Clone, Debug, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CaptureSourceBinding {
    pub app: serde_json::Value,
    pub identity: crate::ProcessOwnerIdentity,
}

impl CaptureSourceBinding {
    pub(crate) fn window(capture: &crate::ScreenCapture) -> Result<Self, EngineError> {
        Ok(Self {
            app: serde_json::to_value(&capture.app).map_err(|_| {
                crate::perception::error("invalid_image", "capture source serialization failed")
            })?,
            identity: capture.source_identity.clone().ok_or_else(|| {
                crate::perception::error(
                    "capture_target_unavailable",
                    "capture source birth is missing",
                )
            })?,
        })
    }
    pub(crate) fn current_app(&self) -> Result<crate::RunningApplication, EngineError> {
        let app: crate::RunningApplication = serde_json::from_value(self.app.clone())
            .map_err(|_| crate::perception::error("invalid_image", "capture source is invalid"))?;
        let live = crate::process_owner_identity(app.pid).map_err(|_| {
            crate::perception::error(
                "capture_target_unavailable",
                "captured process is unavailable",
            )
        })?;
        if app.pid != self.identity.pid || live != self.identity {
            return Err(crate::perception::error(
                "capture_target_unavailable",
                "captured process birth changed",
            ));
        }
        #[cfg(target_os = "macos")]
        {
            let current = crate::native::resolve_target(&crate::AppTarget::Pid { pid: app.pid })?;
            if current.bundle_id != app.bundle_id || current.name != app.name {
                return Err(crate::perception::error(
                    "capture_target_unavailable",
                    "captured app identity changed",
                ));
            }
            if crate::process_owner_identity(app.pid).ok().as_ref() != Some(&self.identity) {
                return Err(crate::perception::error(
                    "capture_target_unavailable",
                    "captured process birth changed during validation",
                ));
            }
        }
        Ok(app)
    }
}

fn display_sources(
    capture: &crate::DisplayCapture,
) -> Result<Vec<CaptureSourceBinding>, EngineError> {
    let mut seen = HashSet::new();
    let mut sources = Vec::new();
    for window in &capture.windows {
        let identity = window.source_identity.clone().ok_or_else(|| {
            crate::perception::error(
                "capture_target_unavailable",
                "display source birth is missing",
            )
        })?;
        if seen.insert(identity.clone()) {
            sources.push(CaptureSourceBinding {
                app: serde_json::to_value(&window.app).map_err(|_| {
                    crate::perception::error("invalid_image", "display source serialization failed")
                })?,
                identity,
            });
        }
    }
    Ok(sources)
}

struct CaptureImageIdentity {
    capture_id: String,
    captured_at: String,
    mime_type: String,
    width: u32,
    height: u32,
}

impl LocalEngine {
    pub(crate) fn capture_artifact_admission(
        &self,
        request: &crate::EngineRequest,
        control: RequestControl,
    ) -> Result<RequestControl, EngineError> {
        let requested = match request {
            crate::EngineRequest::Capture(_)
            | crate::EngineRequest::CaptureDisplay(_)
            | crate::EngineRequest::PerceiveDisplay { .. }
            | crate::EngineRequest::Zoom(_) => true,
            crate::EngineRequest::Perceive(options) => {
                options.include_screenshot || options.marks.is_some()
            }
            crate::EngineRequest::ActionContract(options) => options.options.include_screenshot,
            crate::EngineRequest::Teach(options) => options.capture,
            crate::EngineRequest::NativeBatch(args) => {
                args.get("finalCapture")
                    .is_some_and(|value| !value.is_null() && *value != false)
                    || args["steps"]
                        .as_array()
                        .is_some_and(|steps| steps.iter().any(|step| step["type"] == "capture"))
            }
            _ => false,
        };
        if !requested {
            return Ok(control);
        }
        control.check_before_dispatch()?;
        let revision = self
            .capture_artifacts
            .snapshot(&self.worker_health().instance_id, control.session_id())?;
        control.check_before_dispatch()?;
        Ok(control.with_artifact_policy(revision))
    }

    fn image_sources(
        &self,
        image: &crate::PerceptionImage,
    ) -> Result<Vec<CaptureSourceBinding>, EngineError> {
        image.source_bindings.clone().ok_or_else(|| {
            crate::perception::error(
                "capture_target_unavailable",
                "capture source birth is missing",
            )
        })
    }

    fn publish_image_bytes(
        &self,
        bytes: &[u8],
        metadata: serde_json::Value,
        sources: Vec<CaptureSourceBinding>,
        identity: CaptureImageIdentity,
        dispatched: bool,
        control: &RequestControl,
    ) -> Result<CaptureArtifact, EngineError> {
        let CaptureImageIdentity { capture_id, captured_at, mime_type, width, height } = identity;
        self.artifact_owner(control, false)?;
        self.capture_artifacts
            .capture_result_gate
            .wait(control.session_id())?;
        let expected = control.artifact_policy().ok_or_else(|| {
            crate::perception::error(
                "capture_policy_changed",
                "capture admission policy is missing",
            )
        })?;
        let instance = self.worker_health().instance_id;
        let (store, current) = self
            .capture_artifacts
            .refresh(&instance, control.session_id())?;
        if current != expected {
            return Err(crate::perception::error(
                "capture_policy_changed",
                "capture policy changed since admission",
            ));
        }
        let artifact = CaptureArtifact {
            artifact_id: uuid::Uuid::nil(),
            engine_instance_id: instance.clone(),
            byte_length: bytes.len(),
            sha256: String::new(),
            mime_type,
            pixel_width: width,
            pixel_height: height,
            capture_id,
            captured_at,
            privacy_revision: expected.into(),
            expires_in_ms: 120_000,
            expires_at: String::new(),
            source_app: sources
                .first()
                .map_or(serde_json::Value::Null, |source| source.app.clone()),
            source_bindings: sources,
            metadata,
        };
        self.artifact_app_allowed(&artifact, control)?;
        let artifact = store.publish(control.session_id(), artifact, bytes)?;
        let ready = (|| {
            let (_, current) = self
                .capture_artifacts
                .refresh(&instance, control.session_id())?;
            if current != expected {
                return Err(crate::perception::error(
                    "capture_policy_changed",
                    "capture policy changed during publication",
                ));
            }
            self.artifact_app_allowed(&artifact, control)?;
            if dispatched {
                control.check_after_dispatch()
            } else {
                control.check_before_dispatch()
            }
        })();
        if let Err(error) = ready {
            store.revoke_artifact(control.session_id(), artifact.artifact_id);
            return Err(error);
        }
        Ok(artifact)
    }

    /// Adds action aliases before publishing, so descriptor and nested object metadata agree.
    pub(crate) fn capture_image_value(
        &self,
        mut image: crate::PerceptionImage,
        legacy_base64: bool,
        action_aliases: bool,
        dispatched: bool,
        control: &RequestControl,
    ) -> Result<serde_json::Value, EngineError> {
        use base64::Engine as _;
        let sources = if control.artifact_output() {
            self.image_sources(&image)?
        } else {
            Vec::new()
        };
        let bytes = std::mem::take(&mut image.data);
        if image.artifact.is_some() || bytes.is_empty() {
            return Err(crate::perception::error(
                "invalid_image",
                "image has an invalid body representation",
            ));
        }
        let mut metadata = serde_json::to_value(&image).map_err(|_| {
            crate::perception::error("invalid_image", "image metadata serialization failed")
        })?;
        let object = metadata.as_object_mut().expect("typed image metadata");
        object.remove("data");
        object.remove("artifact");
        if action_aliases {
            object.insert("width".into(), serde_json::json!(image.pixel_width));
            object.insert("height".into(), serde_json::json!(image.pixel_height));
            object.insert("frame".into(), serde_json::json!(image.bounds));
        }
        if control.artifact_output() {
            let artifact = self.publish_image_bytes(
                &bytes,
                metadata.clone(),
                sources,
                CaptureImageIdentity {
                    capture_id: image.capture_id,
                    captured_at: image.captured_at,
                    mime_type: image.mime_type,
                    width: image.pixel_width,
                    height: image.pixel_height,
                },
                dispatched,
                control,
            )?;
            metadata["artifact"] = serde_json::to_value(artifact).map_err(|_| {
                crate::perception::error(
                    "invalid_image",
                    "artifact descriptor serialization failed",
                )
            })?;
        } else if legacy_base64 {
            metadata["data"] =
                serde_json::json!(base64::engine::general_purpose::STANDARD.encode(bytes));
        } else {
            metadata["data"] = serde_json::json!(bytes);
        }
        Ok(metadata)
    }

    fn detach_image(
        &self,
        image: &mut crate::PerceptionImage,
        control: &RequestControl,
    ) -> Result<(), EngineError> {
        let sources = self.image_sources(image)?;
        if image.artifact.is_some() || image.data.is_empty() {
            return Err(crate::perception::error(
                "invalid_image",
                "image has an invalid body representation",
            ));
        }
        let bytes = std::mem::take(&mut image.data);
        let mut metadata = serde_json::to_value(&*image).map_err(|_| {
            crate::perception::error("invalid_image", "image metadata serialization failed")
        })?;
        metadata
            .as_object_mut()
            .expect("typed image metadata")
            .remove("artifact");
        metadata
            .as_object_mut()
            .expect("typed image metadata")
            .remove("data");
        image.artifact = Some(self.publish_image_bytes(
            &bytes,
            metadata,
            sources,
            CaptureImageIdentity {
                capture_id: image.capture_id.clone(),
                captured_at: image.captured_at.clone(),
                mime_type: image.mime_type.clone(),
                width: image.pixel_width,
                height: image.pixel_height,
            },
            false,
            control,
        )?);
        Ok(())
    }

    pub(crate) fn detach_capture_artifact(
        &self,
        response: &mut EngineResponse,
        control: &RequestControl,
    ) -> Result<(), EngineError> {
        match response {
            EngineResponse::Perception(result) => {
                if let Some(image) = &mut result.screenshot {
                    self.detach_image(image, control)?;
                }
            }
            EngineResponse::Image(image) => self.detach_image(image, control)?,
            EngineResponse::Capture(capture) => {
                let sources = vec![CaptureSourceBinding::window(capture)?];
                let bytes = std::mem::take(&mut capture.png);
                let mut metadata = serde_json::to_value(&*capture).map_err(|_| {
                    crate::perception::error(
                        "invalid_image",
                        "capture metadata serialization failed",
                    )
                })?;
                metadata
                    .as_object_mut()
                    .expect("typed capture metadata")
                    .remove("png");
                metadata
                    .as_object_mut()
                    .expect("typed capture metadata")
                    .remove("artifact");
                capture.artifact = Some(self.publish_image_bytes(
                    &bytes,
                    metadata,
                    sources,
                    CaptureImageIdentity {
                        capture_id: uuid::Uuid::new_v4().to_string(),
                        captured_at: chrono::Utc::now().to_rfc3339(),
                        mime_type: "image/png".into(),
                        width: capture.pixel_width,
                        height: capture.pixel_height,
                    },
                    false,
                    control,
                )?);
            }
            EngineResponse::CaptureDisplay(capture) => {
                let sources = display_sources(capture)?;
                let bytes = std::mem::take(&mut capture.png);
                let mut metadata = serde_json::to_value(&*capture).map_err(|_| {
                    crate::perception::error(
                        "invalid_image",
                        "display metadata serialization failed",
                    )
                })?;
                metadata
                    .as_object_mut()
                    .expect("typed display metadata")
                    .remove("png");
                metadata
                    .as_object_mut()
                    .expect("typed display metadata")
                    .remove("artifact");
                capture.artifact = Some(self.publish_image_bytes(
                    &bytes,
                    metadata,
                    sources,
                    CaptureImageIdentity {
                        capture_id: uuid::Uuid::new_v4().to_string(),
                        captured_at: chrono::Utc::now().to_rfc3339(),
                        mime_type: "image/png".into(),
                        width: capture.pixel_width,
                        height: capture.pixel_height,
                    },
                    false,
                    control,
                )?);
            }
            _ => {}
        }
        Ok(())
    }
}
