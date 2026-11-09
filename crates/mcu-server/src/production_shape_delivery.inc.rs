impl ResultShape {
    fn owned_file_available(&self, path: &std::path::Path, bytes: u64) -> bool {
        bytes > 0
            && path.parent() == Some(self.directory.as_path())
            && std::fs::symlink_metadata(path)
                .ok()
                .is_some_and(|metadata| metadata.file_type().is_file() && metadata.len() == bytes)
    }

    pub(super) fn text_available(
        &self,
        result: &CallToolResult,
        delivery: &ShapeDelivery,
        source: usize,
    ) -> bool {
        let Some((_, access)) = delivery
            .text_sources
            .iter()
            .find(|(index, _)| *index == source)
        else {
            return false;
        };
        let Some(&position) = delivery.source_positions.get(source) else {
            return false;
        };
        let Some(block) = result.content.get(position) else {
            return false;
        };
        let value = serde_json::to_value(block).unwrap_or_default();
        match access {
            TextAccess::Inline => value["type"] == "text" && value["text"].is_string(),
            TextAccess::Resource(uri) => {
                result
                    .content
                    .get(position + 1)
                    .and_then(|block| serde_json::to_value(block).ok())
                    .is_some_and(|value| {
                        value["type"] == "resource_link"
                            && value["uri"].as_str() == Some(uri.as_str())
                    })
                    && self.resources.available(uri)
            }
            TextAccess::File { path, bytes } => {
                result
                    .content
                    .get(position + 1)
                    .and_then(|block| serde_json::to_value(block).ok())
                    .and_then(|value| {
                        value["text"]
                            .as_str()
                            .and_then(|text| serde_json::from_str::<serde_json::Value>(text).ok())
                    })
                    .is_some_and(|value| {
                        value["resultFile"]["path"]
                            .as_str()
                            .is_some_and(|value| std::path::Path::new(value) == path.as_path())
                            && value["resultFile"]["bytes"].as_u64() == Some(*bytes)
                    })
                    && self.owned_file_available(path, *bytes)
            }
        }
    }

    pub(super) fn image_available(
        &self,
        result: &CallToolResult,
        delivery: &ShapeDelivery,
        ordinal: usize,
    ) -> bool {
        if delivery.image_provenance.get(&ordinal).is_some_and(|provenance| provenance.validate().is_err()) { return false; }
        let Some(&position) = delivery.image_positions.get(ordinal) else {
            return false;
        };
        let Some(block) = result.content.get(position) else {
            return false;
        };
        if let ContentBlock::Image(image) = block { return !image.data.is_empty(); }
        let value = serde_json::to_value(block).unwrap_or_default();
        let Some(file) = value["text"]
            .as_str()
            .and_then(|text| serde_json::from_str::<serde_json::Value>(text).ok())
        else {
            return false;
        };
        let Some(path) = file["imageFile"]["path"].as_str() else {
            return false;
        };
        let Some(bytes) = file["imageFile"]["bytes"].as_u64() else {
            return false;
        };
        delivery.image_witnesses.get(&ordinal).is_some_and(|witness| {
            witness.file.path == std::path::Path::new(path) && witness.public["bytes"].as_u64() == Some(bytes)
                && file["imageFile"] == witness.public && witness.valid()
        })
    }

    /// Pre-handoff only. Completed public files keep their advertised lifetime.
    pub(super) fn redact_unavailable_images(&self, result: &mut CallToolResult, delivery: &ShapeDelivery) -> bool {
        let mut failed = false;
        for (ordinal, position) in delivery.image_positions.iter().copied().enumerate() {
            if !self.image_available(result, delivery, ordinal) {
                if let Some(witness) = delivery.image_witnesses.get(&ordinal) { witness.file.remove_unpublished(); }
                if let Some(block) = result.content.get_mut(position) {
                    *block = ContentBlock::text("image_output_failed: the verified image is no longer available; preserve action outcomes and do not replay");
                }
                failed = true;
            }
        }
        if failed { result.is_error = Some(true); }
        failed
    }

    /// Verify a JS sidecar's absolute pre-shape content index survived shaping.
    pub(super) fn source_available(
        &self,
        result: &CallToolResult,
        delivery: &ShapeDelivery,
        source: usize,
    ) -> bool {
        if delivery
            .text_sources
            .iter()
            .any(|(index, _)| *index == source)
        {
            return self.text_available(result, delivery, source);
        }
        let Some(&position) = delivery.source_positions.get(source) else {
            return false;
        };
        delivery
            .image_positions
            .iter()
            .position(|candidate| *candidate == position)
            .is_some_and(|ordinal| self.image_available(result, delivery, ordinal))
    }
}
