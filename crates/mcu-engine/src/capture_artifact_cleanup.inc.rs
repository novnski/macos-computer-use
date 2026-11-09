impl CaptureArtifactStore {
    fn expire_locked(state: &mut State) {
        state
            .released_leases
            .retain(|_, released| released.elapsed() < LIFETIME);
        for entry in state.entries.values_mut() {
            if entry.created.elapsed() >= LIFETIME {
                entry.available = false;
            }
        }
    }

    /// Coalesced cleanup is off the caller's control path and never holds the
    /// state mutex while touching files. In-flight writers/readers remain charged.
    fn request_cleanup(&self) {
        use std::sync::atomic::Ordering;
        let needed = {
            let mut state = self
                .state
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            Self::expire_locked(&mut state);
            let pinned: HashSet<Uuid> = state
                .leases
                .values()
                .map(|lease| lease.artifact_id)
                .collect();
            state.entries.iter().any(|(id, entry)| {
                !entry.available && !entry.writing && !entry.deleting && !pinned.contains(id)
            })
        };
        if !needed {
            return;
        }
        self.cleanup_pending.store(true, Ordering::Release);
        if self
            .cleanup_running
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .is_err()
        {
            return;
        }
        let store = self.clone();
        let spawned = std::thread::Builder::new()
            .name("mcu-capture-cleanup".into())
            .spawn(move || {
                loop {
                    store.cleanup_pending.store(false, Ordering::Release);
                    store.cleanup_once();
                    store.cleanup_running.store(false, Ordering::Release);
                    if !store.cleanup_pending.load(Ordering::Acquire)
                        || store
                            .cleanup_running
                            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
                            .is_err()
                    {
                        break;
                    }
                }
            });
        if spawned.is_err() {
            self.cleanup_running.store(false, Ordering::Release);
            let mut state = self
                .state
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            state.cleanup_failures = state.cleanup_failures.saturating_add(1);
        }
    }

    fn cleanup_once(&self) {
        let selected = {
            let mut state = self
                .state
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            Self::expire_locked(&mut state);
            let pinned: HashSet<Uuid> = state
                .leases
                .values()
                .map(|lease| lease.artifact_id)
                .collect();
            state
                .entries
                .iter_mut()
                .filter_map(|(id, entry)| {
                    if entry.available || entry.writing || entry.deleting || pinned.contains(id) {
                        return None;
                    }
                    entry.deleting = true;
                    Some(*id)
                })
                .collect::<Vec<_>>()
        };
        for id in selected {
            let removed = files::unlink(&self.directory, id);
            let mut state = self
                .state
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            match removed {
                Ok(()) => {
                    state.entries.remove(&id);
                }
                Err(_) => {
                    if let Some(entry) = state.entries.get_mut(&id) {
                        entry.deleting = false;
                    }
                    state.cleanup_failures = state.cleanup_failures.saturating_add(1);
                }
            }
        }
    }
}
