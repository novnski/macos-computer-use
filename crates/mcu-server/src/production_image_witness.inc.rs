// Receipts are private, single-use, source-bound and never authorize an action.
#[derive(Clone)]
struct CreatedOutputFile {
    path: PathBuf,
    handle: std::sync::Arc<std::fs::File>,
    device: u64,
    inode: u64,
    uid: u32,
}
impl CreatedOutputFile {
    fn remove_unpublished(&self) {
        use std::os::unix::fs::MetadataExt;
        let Ok(held) = self.handle.metadata() else { return; };
        let Ok(current) = std::fs::symlink_metadata(&self.path) else { return; };
        if current.file_type().is_file() && current.dev() == self.device && current.ino() == self.inode
            && current.uid() == self.uid && held.dev() == self.device && held.ino() == self.inode {
            let _ = std::fs::remove_file(&self.path);
        }
    }
}
struct SavedImage {
    public: serde_json::Value,
    file: CreatedOutputFile,
}
#[derive(Clone)]
struct ImageWitness {
    public: serde_json::Value,
    file: CreatedOutputFile,
    sha256: Vec<u8>,
}
#[derive(Clone)]
struct ImageMaterialization {
    source: usize,
    fingerprint: Vec<u8>,
    file: Option<ImageWitness>,
    provenance: Option<std::sync::Arc<dyn mcu_js::JsImageProvenance>>,
    created: std::time::Instant,
}
impl ImageMaterialization {
    fn discard_unpublished(self) {
        if let Some(witness) = self.file { witness.file.remove_unpublished(); }
    }
}
type MaterializedBlock = (
    ContentBlock,
    Option<ImageWitness>,
    Option<std::sync::Arc<dyn mcu_js::JsImageProvenance>>,
);

fn block_fingerprint(block: &ContentBlock) -> Vec<u8> {
    use sha2::{Digest, Sha256};
    let mut digest = Sha256::new();
    match block {
        ContentBlock::Image(image) => {
            digest.update(image.mime_type.as_bytes());
            digest.update([0]);
            digest.update(image.data.as_bytes());
        }
        ContentBlock::Text(text) => digest.update(text.text.as_bytes()),
        _ => digest.update(b"unsupported"),
    }
    digest.finalize().to_vec()
}
fn receipt_token(block: &ContentBlock) -> Option<&str> {
    let meta = match block {
        ContentBlock::Image(image) => &image.meta,
        ContentBlock::Text(text) => &text.meta,
        _ => return None,
    };
    meta.as_ref()?.get("__mcuImageMaterialization")?.as_str()
}

// Read no more than the advertised bytes plus one, then recheck the opened file. The
// checkpoint is used only by the private external-mutation E2E; ordinary reads pass a no-op.
fn exact_file_digest(file: &mut std::fs::File, before: &std::fs::Metadata, checkpoint: impl FnOnce()) -> (Option<Vec<u8>>, u64) {
    use sha2::{Digest, Sha256};
    use std::io::Read;
    use std::os::unix::fs::MetadataExt;
    checkpoint();
    let Some(limit) = before.len().checked_add(1) else { return (None, 0); };
    let mut consumed = 0u64;
    let mut digest = Sha256::new();
    let mut buffer = [0u8; 8192];
    while consumed < limit {
        let remaining = (limit - consumed).min(buffer.len() as u64) as usize;
        let count = match file.read(&mut buffer[..remaining]) { Ok(count) => count, Err(_) => return (None, consumed) };
        if count == 0 { break; }
        consumed += count as u64;
        digest.update(&buffer[..count]);
    }
    let after = match file.metadata() { Ok(after) => after, Err(_) => return (None, consumed) };
    if consumed != before.len() || after.len() != before.len() || after.dev() != before.dev()
        || after.ino() != before.ino() || after.uid() != before.uid() || after.mode() != before.mode()
        || after.mtime() != before.mtime() || after.mtime_nsec() != before.mtime_nsec()
        || after.ctime() != before.ctime() || after.ctime_nsec() != before.ctime_nsec()
    { return (None, consumed); }
    (Some(digest.finalize().to_vec()), consumed)
}

impl ImageWitness {
    fn valid(&self) -> bool { self.valid_with_checkpoint(|| {}).0 }

    fn valid_with_checkpoint(&self, checkpoint: impl FnOnce()) -> (bool, u64) {
        use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
        let opened = std::fs::OpenOptions::new().read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC).open(&self.file.path);
        let Ok(mut file) = opened else { return (false, 0); };
        let Ok(metadata) = file.metadata() else { return (false, 0); };
        if !metadata.is_file() || metadata.dev() != self.file.device || metadata.ino() != self.file.inode
            || metadata.len() != self.public["bytes"].as_u64().unwrap_or(0)
            || metadata.len() > 32 * 1024 * 1024
            || metadata.mode() & 0o777 != 0o600 || metadata.uid() != self.file.uid
        { return (false, 0); }
        let (digest, consumed) = exact_file_digest(&mut file, &metadata, checkpoint);
        (digest.as_ref() == Some(&self.sha256), consumed)
    }
}

impl ResultShape {
    fn witness(&self, saved: &SavedImage, _source: usize) -> Result<ImageWitness, String> {
        use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
        let path = &saved.file.path;
        if path.parent() != Some(self.directory.as_path()) { return Err("unowned image file".into()); }
        let mut file = std::fs::OpenOptions::new().read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC).open(path).map_err(|error| error.to_string())?;
        let metadata = file.metadata().map_err(|error| error.to_string())?;
        if !metadata.is_file() || metadata.len() != saved.public["imageFile"]["bytes"].as_u64().unwrap_or(0)
            || metadata.len() == 0 || metadata.len() > 32 * 1024 * 1024
            || metadata.dev() != saved.file.device || metadata.ino() != saved.file.inode
            || metadata.uid() != saved.file.uid || metadata.mode() & 0o777 != 0o600 {
            return Err("image materialization identity mismatch".into());
        }
        let (digest, _) = exact_file_digest(&mut file, &metadata, || {});
        let digest = digest.ok_or("image changed while recording its delivery witness")?;
        Ok(ImageWitness { public:saved.public["imageFile"].clone(), file:saved.file.clone(), sha256:digest })
    }

    fn record_materialization(
        &self, mut block: ContentBlock, source: usize,
        provenance: Option<std::sync::Arc<dyn mcu_js::JsImageProvenance>>,
        file: Option<ImageWitness>,
    ) -> Result<ContentBlock, String> {
        let receipt = ImageMaterialization { source, fingerprint:block_fingerprint(&block), file, provenance, created:std::time::Instant::now() };
        let token = uuid::Uuid::new_v4().to_string();
        let mut pending = self.materialized.lock().expect("image materializations");
        let expired = pending.iter().filter(|(_, receipt)| receipt.created.elapsed() >= std::time::Duration::from_secs(60))
            .map(|(key, _)| key.clone()).collect::<Vec<_>>();
        let expired = expired.into_iter().filter_map(|key| pending.remove(&key)).collect::<Vec<_>>();
        if pending.len() >= 64 {
            drop(pending);
            for expired in expired { expired.discard_unpublished(); }
            receipt.discard_unpublished();
            return Err("too many pending image materializations".into());
        }
        pending.insert(token.clone(), receipt);
        drop(pending);
        for expired in expired { expired.discard_unpublished(); }
        let meta = match &mut block { ContentBlock::Image(image) => &mut image.meta, ContentBlock::Text(text) => &mut text.meta, _ => unreachable!() };
        meta.get_or_insert_with(Default::default).insert("__mcuImageMaterialization".into(), serde_json::json!(token));
        Ok(block)
    }

    fn verify_materialization(
        &self,
        block: &ContentBlock,
        source: usize,
        consume: bool,
    ) -> Result<Option<ImageMaterialization>, String> {
        let Some(token) = receipt_token(block) else {
            return Ok(None);
        };
        let mut pending = self.materialized.lock().expect("image materializations");
        let receipt = if consume {
            pending.remove(token)
        } else {
            pending.get(token).cloned()
        }
        .ok_or("image materialization was already consumed")?;
        drop(pending);
        if receipt.source != source
            || receipt.fingerprint != block_fingerprint(block)
            || receipt.file.as_ref().is_some_and(|file| !file.valid())
        {
            if consume { receipt.discard_unpublished(); }
            return Err("image materialization no longer matches this result source".into());
        }
        let validation_error = receipt.provenance.as_ref().and_then(|provenance| provenance.validate().err());
        if let Some(error) = validation_error {
            if consume { receipt.discard_unpublished(); }
            return Err(error.message);
        }
        Ok(Some(receipt))
    }

    fn materialization(
        &self,
        mut block: ContentBlock,
        source: usize,
    ) -> Result<MaterializedBlock, String> {
        let Some(receipt) = self.verify_materialization(&block, source, true)? else {
            return Ok((block, None, None));
        };
        let meta = match &mut block {
            ContentBlock::Image(image) => &mut image.meta,
            ContentBlock::Text(text) => &mut text.meta,
            _ => unreachable!(),
        };
        if let Some(fields) = meta {
            fields.remove("__mcuImageMaterialization");
            if fields.is_empty() {
                *meta = None;
            }
        }
        Ok((block, receipt.file, receipt.provenance))
    }

    pub(super) fn bind_image_source(
        &self,
        block: &ContentBlock,
        source: usize,
    ) -> Result<(), String> {
        let token = receipt_token(block).ok_or("missing image receipt")?;
        let mut pending = self.materialized.lock().expect("image materializations");
        let receipt = pending.get_mut(token).ok_or("expired image receipt")?;
        if receipt.source != usize::MAX {
            return Err("image receipt already bound".into());
        }
        receipt.source = source;
        Ok(())
    }

    pub(super) fn image_file_growth_probe(&self, delivery: &ShapeDelivery, ordinal: usize, checkpoint: impl FnOnce()) -> (bool, u64) {
        match delivery.image_witnesses.get(&ordinal) {
            Some(witness) => witness.valid_with_checkpoint(checkpoint),
            None => (false, 0),
        }
    }

    pub(super) fn image_source(&self, block: &ContentBlock, source: usize) -> bool {
        if receipt_token(block).is_some() {
            return self
                .verify_materialization(block, source, false)
                .ok()
                .flatten()
                .is_some();
        }
        matches!(block, ContentBlock::Image(_))
    }
}
