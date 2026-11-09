impl NativeJsBridge {
    pub(super) fn perception_capture(
        &self,
        args: Value,
        control: &JsCallContext,
    ) -> Result<JsImage, JsError> {
        let (method, request) = if let Some(args) = args.get("nativePerceive") {
            ("perceive", args.clone())
        } else {
            ("zoom", args["nativeZoom"].clone())
        };
        let app = request["observe"]["target"].to_string();
        let response = self.extra_request(method, request, control, None)?;
        let (image, mut metadata, pair) = match response {
            EngineResponse::Perception(result) => {
                let observation = result.observation.observation_id.clone();
                let screenshot = result.screenshot.ok_or_else(|| {
                    JsError::new("capture_unavailable", "paired capture returned no image")
                })?;
                let capture = screenshot.capture_id.clone();
                let metadata =
                    json!({"observation":result.observation,"ocr":result.ocr,"marks":result.marks});
                (screenshot, metadata, Some((observation, capture)))
            }
            EngineResponse::Image(image) => (image, json!({}), None),
            _ => {
                return Err(JsError::new(
                    "runtime_failure",
                    "mismatched native image reply",
                ));
            }
        };
        let mut image = super::production_shape::resolve_perception_image(
            self.caller.engine.clone(),
            &self.caller.session_id,
            image,
            control.trace.child(),
            mcu_engine::RequestControl::with_timeout_for_session(
                control
                    .deadline
                    .saturating_duration_since(std::time::Instant::now()),
                self.caller.session_id.clone(),
            ),
        )?;
        metadata
            .as_object_mut()
            .unwrap()
            .extend(image.metadata.as_object().unwrap().clone());
        let handle = uuid::Uuid::new_v4().to_string();
        metadata["imageHandle"] = json!(&handle);
        image.metadata = metadata;
        // Retain at most four bounded images. App identity and generation both scope pixels.
        let mut cache = self.images.lock().expect("JS images");
        cache.admit_generation(control)?;
        let images = &mut cache.entries;
        images.retain(|image| image.app != app);
        if images.len() >= 4 {
            images.remove(0);
        }
        images.push(StoredImage {
            app,
            handle,
            generation: control.generation,
            image: image.clone(),
            authority_pair: pair.map(|(observation, capture)| (observation, Some(capture))),
        });
        drop(cache);
        control.check()?;
        Ok(image)
    }
}
