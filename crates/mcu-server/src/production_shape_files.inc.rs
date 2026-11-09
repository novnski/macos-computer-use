impl ResultShape {
    fn save(&self, data: &str, mime: &str) -> Result<SavedImage, String> {
        self.legacy_decodes.fetch_add(1, Ordering::Relaxed);
        let bytes = STANDARD.decode(data).map_err(|_| "invalid base64 image")?;
        self.save_bytes(&bytes, mime)
    }

    fn private_file(&self, bytes: &[u8], extension: &str) -> Result<CreatedOutputFile, String> {
        let mut builder = std::fs::DirBuilder::new();
        builder.recursive(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            builder.mode(0o700);
        }
        builder
            .create(&self.directory)
            .map_err(|error| error.to_string())?;
        // UUID owner directories must be real directories, never another session's symlink.
        if !std::fs::symlink_metadata(&self.directory)
            .map_err(|error| error.to_string())?
            .is_dir()
        {
            return Err("image owner directory is not a directory".into());
        }
        let path = self.directory.join(format!(
            "image-{}.{}",
            self.count.fetch_add(1, Ordering::Relaxed),
            extension
        ));
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let file = options.open(&path).map_err(|error| error.to_string())?;
        use std::os::unix::fs::MetadataExt;
        let metadata = file.metadata().map_err(|error| error.to_string())?;
        let created = CreatedOutputFile {
            path,
            handle: std::sync::Arc::new(file),
            device: metadata.dev(),
            inode: metadata.ino(),
            uid: metadata.uid(),
        };
        let mut writer = created.handle.as_ref();
        if let Err(error) = writer.write_all(bytes) {
            created.remove_unpublished();
            return Err(error.to_string());
        }
        if let Ok(entries) = std::fs::read_dir(&self.directory) {
            for entry in entries.flatten() {
                if entry
                    .metadata()
                    .ok()
                    .and_then(|metadata| metadata.modified().ok())
                    .and_then(|at| at.elapsed().ok())
                    .is_some_and(|age| age > std::time::Duration::from_secs(1800))
                {
                    let _ = std::fs::remove_file(entry.path());
                }
            }
        }
        Ok(created)
    }

    fn save_text(&self, text: &str) -> Result<serde_json::Value, String> {
        let file = self.private_file(text.as_bytes(), "txt")?;
        Ok(json!({"path":file.path,"bytes":text.len(),"expiresInSeconds":1800}))
    }
}
