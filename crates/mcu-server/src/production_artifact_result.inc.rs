impl MigrationServer {
    pub(super) async fn prepare_artifact_result(
        &self,
        tool: &str,
        mut result: CallToolResult,
        cancellation: CancellationToken,
    ) -> CallToolResult {
        let before = result.structured_content.clone().or_else(|| {
            if tool != "macos_batch" {
                return None;
            }
            result
                .content
                .iter()
                .filter_map(|block| block.as_text())
                .find_map(|text| serde_json::from_str::<Value>(&text.text).ok())
        });
        let Some(before) = before else {
            return result;
        };
        let Some(data) = before
            .get("data")
            .filter(|data| super::production_images::contains_artifacts(data))
        else {
            return result;
        };
        let mut data = data.clone();
        let engine = self.engine.clone();
        let session = self.session_id.clone();
        let trace = super::request_trace();
        let control = mcu_engine::RequestControl::with_timeout_for_session(
            std::time::Duration::from_secs(20),
            session.clone(),
        );
        let cancel = control.clone();
        let task = tokio::task::spawn_blocking(move || {
            let extracted = super::production_images::extract_with(
                &mut data,
                50,
                64 * 1024 * 1024,
                &mut |artifact, metadata| {
                    super::production_images::resolve_descriptor_image(
                        engine.clone(),
                        &session,
                        artifact,
                        metadata,
                        trace.child(),
                        control.clone(),
                    )
                },
            );
            (data, extracted)
        });
        tokio::pin!(task);
        let joined = tokio::select! {
            value = &mut task => value,
            _ = cancellation.cancelled() => { cancel.cancel(); task.await }
        };
        let (mut data, extracted) = match joined {
            Ok(value) => value,
            Err(_) => (
                before["data"].clone(),
                Err(crate::production_images::ImageOutputError::new(
                    "image_output_failed",
                    "image resolver did not complete; do not replay",
                )),
            ),
        };
        let name = self
            .client_label
            .lock()
            .expect("client label")
            .clone()
            .unwrap_or_default();
        let mut image_blocks = Vec::new();
        let output = extracted.and_then(|images| {
            for image in images {
                let block = self.result_shape.binary_image(
                    &name,
                    &image,
                    result.content.len() + image_blocks.len(),
                )?;
                image_blocks.push(block);
            }
            Ok(())
        });
        let output_failed = output.is_err();
        if let Err(error) = output {
            super::production_publication::output_failed();
            self.result_shape.discard_unpublished_images(&image_blocks);
            image_blocks.clear();
            super::production_images::strip_image_payloads(&mut data);
            data["requiresObservation"] = json!(true);
            data["imageOutputError"] =
                json!({"code":error.code,"message":error.message,"replay":false});
            result.is_error = Some(true);
        }
        let mut after = before.clone();
        after["data"] = data;
        if result.structured_content.is_some() {
            result.structured_content = Some(after.clone());
        }
        for block in &mut result.content {
            if let Some(text) = block.as_text()
                && serde_json::from_str::<Value>(&text.text)
                    .ok()
                    .is_some_and(|value| {
                        value
                            .get("data")
                            .is_some_and(super::production_images::contains_artifacts)
                    })
            {
                *block = ContentBlock::text(after.to_string());
            }
        }
        result.content.extend(image_blocks);
        if output_failed {
            result.content.push(ContentBlock::text("Image delivery failed after the reported operation. Preserve its dispatched status and effects, obtain a fresh observation, and do not replay the operation."));
        }
        result
    }
}
