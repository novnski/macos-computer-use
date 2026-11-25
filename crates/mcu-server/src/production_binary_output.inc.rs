impl ResultShape {
    pub(super) fn for_image_output(mode: &str) -> Result<Self, String> {
        if !["inline", "file"].contains(&mode) {
            return Err("invalid image output mode".into());
        }
        let mut shape = Self::from_env()?;
        shape.images = mode.into();
        Ok(shape)
    }

    pub(super) fn conversion_counts(&self) -> (u64, u64) {
        (
            self.inline_encodes.load(Ordering::Relaxed),
            self.legacy_decodes.load(Ordering::Relaxed),
        )
    }

    fn save_bytes(&self, bytes: &[u8], mime: &str) -> Result<SavedImage, String> {
        if bytes.len() > 32 * 1024 * 1024 {
            return Err("image exceeds byte budget".into());
        }
        let extension = match mime {
            "image/png" => "png",
            "image/jpeg" => "jpg",
            "image/gif" => "gif",
            "image/webp" => "webp",
            _ => return Err("unsupported image type".into()),
        };
        let file = self.private_file(bytes, extension)?;
        let path = &file.path;
        let mut image =
            json!({"path":path,"mimeType":mime,"bytes":bytes.len(),"expiresInSeconds":1800});
        if let Ok((width, height, _)) = mcu_image::image_dimensions(bytes) {
            image["width"] = json!(width);
            image["height"] = json!(height);
        }
        Ok(SavedImage { public:json!({"imageFile": image}), file })
    }

    pub(super) fn binary_image(
        &self,
        name: &str,
        image: &NativeImage,
        source: usize,
    ) -> Result<ContentBlock, ImageOutputError> {
        image.validate()?;
        if image.bytes.is_empty() || image.bytes.len() > 32 * 1024 * 1024 {
            return Err(ImageOutputError::new(
                "invalid_image",
                "image exceeds encoded byte budget",
            ));
        }
        let (block, file) = if self.file_images(name) {
            let saved = self.save_bytes(&image.bytes, image.mime_type)
                .map_err(|error| ImageOutputError::new("image_output_failed", error))?;
            let witness = match self.witness(&saved, source) {
                Ok(witness) => witness,
                Err(error) => { saved.file.remove_unpublished(); return Err(ImageOutputError::new("image_output_failed", error)); }
            };
            if let Err(error) = image.validate() { saved.file.remove_unpublished(); return Err(error); }
            (ContentBlock::text(saved.public.to_string()), Some(witness))
        } else {
            self.inline_encodes.fetch_add(1, Ordering::Relaxed);
            let encoded = STANDARD.encode(image.bytes.as_ref());
            image.validate()?;
            (ContentBlock::image(encoded, image.mime_type), None)
        };
        self.record_materialization(block, source, image.provenance.clone(), file)
            .map_err(|error| ImageOutputError::new("image_output_failed", error))
    }
}
