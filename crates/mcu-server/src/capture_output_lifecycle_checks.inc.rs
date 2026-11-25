fn checked_output_path(block: &ContentBlock) -> Result<std::path::PathBuf, String> {
    let text = block
        .as_text()
        .ok_or("expected a materialized image file")?;
    let value: Value = serde_json::from_str(&text.text).map_err(|error| error.to_string())?;
    value["imageFile"]["path"]
        .as_str()
        .map(std::path::PathBuf::from)
        .ok_or_else(|| "missing image file path".into())
}

impl MigrationServer {
    async fn check_output_lifecycle(
        &self,
        image: &crate::production_images::NativeImage,
        delivered_file: &std::path::Path,
        app: &str,
    ) -> Result<Value, String> {
        let shape = super::production_shape::ResultShape::for_image_output("file")?;
        let first = shape
            .binary_image("adapter-check", image, 1)
            .map_err(|error| error.message)?;
        let second = shape
            .binary_image("adapter-check", image, 2)
            .map_err(|error| error.message)?;
        let first_path = checked_output_path(&first)?;
        let second_path = checked_output_path(&second)?;
        let mut damaged = std::fs::read(&first_path).map_err(|error| error.to_string())?;
        damaged[0] ^= 1;
        std::fs::write(&first_path, damaged).map_err(|error| error.to_string())?;
        let envelope = json!({"ok":true,"data":{"steps":[{"capture":{"screenshot":{"imageIndex":0}}}],"finalCapture":{"screenshot":{"imageIndex":1}}}});
        let mut result = CallToolResult::success(vec![
            ContentBlock::text(envelope.to_string()),
            first,
            second,
        ]);
        result.structured_content = Some(envelope);
        let (mut result, delivery) = shape.apply("adapter-check", "macos_batch", result);
        if delivery.image_positions != vec![1, 2]
            || shape.image_available(&result, &delivery, 0)
            || !shape.image_available(&result, &delivery, 1)
            || result.structured_content.as_ref().unwrap()["data"]["steps"][0]["capture"]["screenshot"]
                ["contentIndex"]
                != 1
            || result.structured_content.as_ref().unwrap()["data"]["finalCapture"]["screenshot"]["contentIndex"]
                != 2
            || first_path.exists()
            || !second_path.exists()
        {
            return Err(
                "two-image failure changed ordinals or retained the failed unpublished file".into(),
            );
        }

        let capacity = super::production_shape::ResultShape::for_image_output("file")?;
        let mut pending = Vec::new();
        for source in 0..64 {
            pending.push(
                capacity
                    .binary_image("adapter-check", image, source)
                    .map_err(|error| error.message)?,
            );
        }
        let directory = checked_output_path(&pending[0])?
            .parent()
            .ok_or("missing output parent")?
            .to_path_buf();
        let rejected = capacity.binary_image("adapter-check", image, 64);
        if rejected.is_ok()
            || std::fs::read_dir(&directory)
                .map_err(|error| error.to_string())?
                .count()
                != 64
        {
            return Err("receipt-cap refusal left an unpublished output file".into());
        }
        capacity.discard_unpublished_images(&pending);
        if std::fs::read_dir(&directory)
            .map_err(|error| error.to_string())?
            .count()
            != 0
        {
            return Err("pending output discard did not clean its owned files".into());
        }

        let replacement = shape
            .binary_image("adapter-check", image, 0)
            .map_err(|error| error.message)?;
        let replacement_path = checked_output_path(&replacement)?;
        let moved_path = replacement_path.with_extension("owned-moved");
        std::fs::rename(&replacement_path, &moved_path).map_err(|error| error.to_string())?;
        std::fs::write(&replacement_path, b"replacement-must-survive")
            .map_err(|error| error.to_string())?;
        let (replaced, replaced_delivery) = shape.apply(
            "adapter-check",
            "macos_screenshot",
            CallToolResult::success(vec![replacement]),
        );
        if shape.image_available(&replaced, &replaced_delivery, 0)
            || std::fs::read(&replacement_path).map_err(|error| error.to_string())?
                != b"replacement-must-survive"
        {
            return Err("validation deleted or accepted a substituted file".into());
        }
        std::fs::remove_file(&replacement_path).map_err(|error| error.to_string())?;
        std::fs::remove_file(&moved_path).map_err(|error| error.to_string())?;

        let late = shape
            .binary_image("adapter-check", image, 0)
            .map_err(|error| error.message)?;
        let late_path = checked_output_path(&late)?;
        let (mut late, late_delivery) =
            shape.apply("adapter-check", "macos_screenshot", CallToolResult::success(vec![late]));
        self.public_request("diagnostic", json!({"operation":"capture_artifacts","command":{"action":"set_excluded","key":app,"excluded":true}}), CancellationToken::new()).await.map_err(|error| error.message)?;
        shape.redact_unavailable_images(&mut result, &delivery);
        let privacy_result = if shape.redact_unavailable_images(&mut late, &late_delivery)
            && !late_path.exists()
            && delivered_file.exists()
        {
            Ok(())
        } else {
            Err("late privacy failure retained an unpublished copy or deleted a completed public file".to_owned())
        };
        let restored = self.public_request("diagnostic", json!({"operation":"capture_artifacts","command":{"action":"set_excluded","key":app,"excluded":false}}), CancellationToken::new()).await.map_err(|error| error.message);
        restored?;
        privacy_result?;
        Ok(
            json!({"twoImageOrdinalsPreserved":true,"failedFirstCopyRemoved":true,"receiptCapCopyRemoved":true,"substitutedFilePreserved":true,"latePrivateCopyRemoved":true,"completedPublicFileRetained":true}),
        )
    }
}
