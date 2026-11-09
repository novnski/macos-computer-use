impl CaptureArtifactStore {
    /// Reserve under the mutex, perform all I/O without it, then commit only
    /// against the still-live owner and unchanged privacy revision.
    pub fn publish(
        &self,
        owner: &str,
        mut artifact: CaptureArtifact,
        bytes: &[u8],
    ) -> Result<CaptureArtifact, EngineError> {
        files::validate_image(
            bytes,
            &artifact.mime_type,
            artifact.pixel_width,
            artifact.pixel_height,
        )?;
        if bytes.len() > IMAGE_BYTES || artifact.byte_length != bytes.len() {
            return Err(error(
                "invalid_image",
                "encoded capture exceeds its declared bound",
            ));
        }
        artifact.artifact_id = Uuid::new_v4();
        artifact.engine_instance_id.clone_from(&self.instance);
        artifact.sha256 = format!("{:x}", Sha256::digest(bytes));
        artifact.expires_in_ms = LIFETIME.as_millis() as u64;
        artifact.expires_at = (chrono::Utc::now() + chrono::Duration::seconds(120)).to_rfc3339();
        let id = artifact.artifact_id;
        self.request_cleanup();
        let inject_failure = {
            let mut state = self
                .state
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            Self::expire_locked(&mut state);
            if !state.live_sessions.contains(owner)
                || state.privacy_revision != artifact.privacy_revision
            {
                return Err(error(
                    "capture_artifact_unavailable",
                    "capture owner or privacy revision expired",
                ));
            }
            let session = state.entries.values().filter(|entry| entry.owner == owner);
            let session_count = session.clone().count();
            let session_bytes: usize = session.map(|entry| entry.artifact.byte_length).sum();
            let global_bytes: usize = state
                .entries
                .values()
                .map(|entry| entry.artifact.byte_length)
                .sum();
            if session_count >= SESSION_IMAGES
                || state.entries.len() >= GLOBAL_IMAGES
                || session_bytes.saturating_add(bytes.len()) > SESSION_BYTES
                || global_bytes.saturating_add(bytes.len()) > GLOBAL_BYTES
            {
                return Err(error(
                    "capture_artifact_capacity",
                    "encoded capture storage capacity reached",
                ));
            }
            let fail = state.fail_next_publish.as_deref() == Some(owner);
            if fail {
                state.fail_next_publish = None;
            }
            state.entries.insert(
                id,
                Entry {
                    owner: owner.into(),
                    artifact: artifact.clone(),
                    identity: None,
                    created: Instant::now(),
                    available: false,
                    revoked: false,
                    writing: true,
                    deleting: false,
                },
            );
            fail
        };
        let mut file = match files::create(&self.directory, id) {
            Ok(file) => file,
            Err(failure) => {
                // No file was created by us. Never unlink a colliding path.
                self.state
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner)
                    .entries
                    .remove(&id);
                return Err(failure);
            }
        };
        let written = (|| {
            file.write_all(bytes).map_err(files::io_error)?;
            self.publication_gate.wait(owner)?;
            if inject_failure {
                return Err(error(
                    "capture_artifact_io",
                    "injected private capture publication failure",
                ));
            }
            file.seek(SeekFrom::Start(0)).map_err(files::io_error)?;
            let identity = files::file_identity(&file, bytes.len())?;
            let mut verified = Vec::with_capacity(bytes.len());
            (&mut file)
                .take(bytes.len() as u64 + 1)
                .read_to_end(&mut verified)
                .map_err(files::io_error)?;
            files::verify_bytes(&verified, &artifact)?;
            Ok(identity)
        })();
        drop(file);
        let outcome = {
            let mut state = self
                .state
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            let owner_live = state.live_sessions.contains(owner);
            let policy_matches = state.privacy_revision == artifact.privacy_revision;
            let entry = state
                .entries
                .get_mut(&id)
                .expect("reserved writer remains indexed");
            entry.writing = false;
            match written {
                Ok(identity)
                    if owner_live
                        && policy_matches
                        && !entry.revoked
                        && entry.created.elapsed() < LIFETIME =>
                {
                    entry.identity = Some(identity);
                    entry.available = true;
                    Ok(artifact)
                }
                Ok(identity) => {
                    entry.identity = Some(identity);
                    entry.revoked = true;
                    Err(error(
                        "capture_artifact_unavailable",
                        "capture was revoked while publishing",
                    ))
                }
                Err(failure) => {
                    entry.revoked = true;
                    Err(failure)
                }
            }
        };
        self.request_cleanup();
        outcome
    }

    pub fn acquire(
        &self,
        owner: &str,
        instance: &str,
        id: Uuid,
        privacy_revision: &str,
        token: Uuid,
    ) -> Result<CaptureArtifactLease, EngineError> {
        self.request_cleanup();
        let lease = {
            let mut state = self
                .state
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            Self::expire_locked(&mut state);
            if instance != self.instance
                || state.privacy_revision != privacy_revision
                || !state.live_sessions.contains(owner)
            {
                return Err(error(
                    "capture_artifact_unavailable",
                    "capture handle is unavailable",
                ));
            }
            if state
                .released_leases
                .contains_key(&(owner.to_owned(), token))
            {
                return Err(error(
                    "capture_artifact_unavailable",
                    "capture lease was already released",
                ));
            }
            if state.released_leases.len() >= GLOBAL_RELEASED_LEASES
                || state
                    .released_leases
                    .keys()
                    .filter(|(session, _)| session == owner)
                    .count()
                    >= SESSION_RELEASED_LEASES
            {
                return Err(error(
                    "capture_artifact_capacity",
                    "capture lease recovery history is full",
                ));
            }
            let entry = state
                .entries
                .get(&id)
                .filter(|entry| {
                    entry.owner == owner && entry.available && !entry.writing && !entry.deleting
                })
                .ok_or_else(|| {
                    error(
                        "capture_artifact_unavailable",
                        "capture handle is unavailable",
                    )
                })?;
            let artifact = entry.artifact.clone();
            let identity = entry.identity.clone().expect("published identity");
            let reads = state.leases.values().filter(|lease| lease.owner == owner);
            let session_count = reads.clone().count();
            let session_bytes: usize = reads.map(|lease| lease.bytes).sum();
            let global_bytes: usize = state.leases.values().map(|lease| lease.bytes).sum();
            if session_count >= SESSION_READS
                || state.leases.len() >= GLOBAL_READS
                || session_bytes.saturating_add(artifact.byte_length) > SESSION_BYTES
                || global_bytes.saturating_add(artifact.byte_length) > GLOBAL_BYTES
            {
                return Err(error(
                    "capture_artifact_capacity",
                    "capture read capacity reached",
                ));
            }
            if state.leases.contains_key(&token) {
                return Err(error(
                    "capture_artifact_unavailable",
                    "capture read lease already exists",
                ));
            }
            state.leases.insert(
                token,
                Lease {
                    owner: owner.into(),
                    artifact_id: id,
                    bytes: artifact.byte_length,
                },
            );
            CaptureArtifactLease {
                token,
                artifact,
                path: self.root.join(files::filename(id)),
                directory: self.directory_identity.clone(),
                file: identity,
            }
        };
        // The read is already pinned. File checks and invalidation never share a lock.
        let opened = files::open(&self.directory, id).and_then(|file| {
            if files::file_identity(&file, lease.artifact.byte_length)? != lease.file {
                return Err(error(
                    "capture_artifact_unavailable",
                    "capture file identity changed",
                ));
            }
            self.validate_lease(owner, lease.token, privacy_revision)
        });
        if let Err(failure) = opened {
            self.release(owner, lease.token);
            return Err(failure);
        }
        Ok(lease)
    }
}
