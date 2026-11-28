impl MigrationServer {
    async fn resolved_native_image(
        &self,
        image: PerceptionImage,
        cancellation: CancellationToken,
    ) -> PublicResult<crate::production_images::NativeImage> {
        let engine = self.engine.clone();
        let session = self.session_id.clone();
        let control = mcu_engine::RequestControl::with_timeout_for_session(
            std::time::Duration::from_secs(10),
            session.clone(),
        );
        let abort = control.clone();
        let trace = super::request_trace();
        let task = tokio::task::spawn_blocking(move || {
            super::production_images::resolve_perception_image(
                engine, &session, image, trace, control,
            )
        });
        tokio::pin!(task);
        let resolved = tokio::select! {
            result = &mut task => result,
            _ = cancellation.cancelled() => { abort.cancel(); task.await }
        }
        .map_err(|error| PublicError::invalid(error.to_string()))?
        .map_err(|error| PublicError {
            code: error.code.into(),
            message: error.message,
            details: json!({"delivery":"not_delivered"}),
        })?;
        Ok(resolved)
    }

    async fn native_image_result(
        &self,
        image: PerceptionImage,
        cancellation: CancellationToken,
    ) -> PublicResult<CallToolResult> {
        let image = self.resolved_native_image(image, cancellation).await?;
        let name = self
            .client_label
            .lock()
            .expect("client label")
            .clone()
            .unwrap_or_default();
        let block = self
            .result_shape
            .binary_image(&name, &image, 1)
            .map_err(|error| PublicError {
                code: error.code.into(),
                message: error.message,
                details: json!({"delivery":"not_delivered"}),
            })?;
        let mut result = success(image.metadata);
        result.content.push(block);
        result.structured_content = None;
        Ok(result)
    }
}
