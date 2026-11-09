#[derive(Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DeskJournalEntry {
    pid: i32,
    bundle_id: Option<String>,
    executable: String,
    launched_at: f64,
    window_id: u32,
    original: WindowBounds,
}
#[derive(serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DeskJournal {
    version: u32,
    entries: Vec<DeskJournalEntry>,
}
fn desk_state_directory() -> std::path::PathBuf {
    std::env::var_os("MACOS_COMPUTER_USE_DESKTOP_STATE_DIR")
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|| {
            std::path::PathBuf::from(std::env::var_os("HOME").unwrap_or_default())
                .join("Library/Caches/macos-computer-use/rust-engine/desktop")
        })
}
fn desk_journal_path() -> std::path::PathBuf {
    desk_state_directory().join("agent-desk.json")
}
fn desk_safe_file(path: &std::path::Path) -> Result<std::fs::File, EngineError> {
    use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
    let file = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC)
        .open(path)
        .map_err(|_| desktop_error("agent_desk_journal_unavailable"))?;
    let metadata = file
        .metadata()
        .map_err(|_| desktop_error("agent_desk_journal_unavailable"))?;
    if !metadata.is_file()
        || metadata.uid() != unsafe { libc::getuid() }
        || metadata.nlink() != 1
        || metadata.mode() & 0o077 != 0
    {
        return Err(desktop_error("agent_desk_journal_unsafe"));
    }
    Ok(file)
}
impl DesktopOwner {
    fn acquire_desk_journal(&mut self) -> Result<(), EngineError> {
        use std::os::{
            fd::AsRawFd,
            unix::fs::{DirBuilderExt, MetadataExt},
        };
        if self.desk.journal_lock.is_some() {
            return Ok(());
        }
        let directory = desk_state_directory();
        std::fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(&directory)
            .map_err(|_| desktop_error("agent_desk_journal_unavailable"))?;
        let metadata = std::fs::symlink_metadata(&directory)
            .map_err(|_| desktop_error("agent_desk_journal_unavailable"))?;
        if !metadata.is_dir()
            || metadata.file_type().is_symlink()
            || metadata.uid() != unsafe { libc::getuid() }
            || metadata.mode() & 0o077 != 0
        {
            return Err(desktop_error("agent_desk_journal_unsafe"));
        }
        let file = desk_safe_file(&directory.join("owner.lock"))?;
        if unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } != 0 {
            return Err(desktop_error("agent_desk_owned_by_another_engine"));
        }
        self.desk.journal_lock = Some(file);
        Ok(())
    }
    fn write_desk_journal(&mut self) -> Result<(), EngineError> {
        let result = self.write_desk_journal_inner();
        self.desk.journal_dirty = result.is_err();
        result
    }
    fn write_desk_journal_inner(&self) -> Result<(), EngineError> {
        use std::io::Write;
        use std::os::unix::fs::OpenOptionsExt;
        if self
            .desk
            .last_recovery
            .as_ref()
            .is_some_and(|recovery| recovery["error"].is_string())
        {
            return Err(desktop_error("agent_desk_journal_invalid"));
        }
        if self.desk.journal_lock.is_none() {
            if self.desk.recovery_pending.is_empty()
                && self
                    .desk
                    .targets
                    .values()
                    .all(|target| target.windows.is_empty())
            {
                return Ok(());
            }
            return Err(desktop_error("agent_desk_journal_not_owned"));
        }
        let mut entries = self.desk.recovery_pending.clone();
        for target in self.desk.targets.values() {
            for window in &target.windows {
                entries.push(DeskJournalEntry {
                    pid: target.identity.app.pid,
                    bundle_id: target.identity.app.bundle_id.clone(),
                    executable: target.identity.executable.clone(),
                    launched_at: target.identity.launched_at,
                    window_id: window.id,
                    original: window.original,
                });
            }
        }
        let directory = desk_state_directory();
        let path = desk_journal_path();
        if entries.is_empty() {
            match std::fs::remove_file(&path) {
                Ok(()) => {}
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(_) => return Err(desktop_error("agent_desk_journal_clear_failed")),
            };
            std::fs::File::open(&directory)
                .and_then(|file| file.sync_all())
                .map_err(|_| desktop_error("agent_desk_journal_sync_failed"))?;
            return Ok(());
        }
        let bytes = serde_json::to_vec(&DeskJournal {
            version: 1,
            entries,
        })
        .map_err(|_| desktop_error("agent_desk_journal_encoding_failed"))?;
        if bytes.len() > 2 * 1024 * 1024 {
            return Err(desktop_error("agent_desk_journal_limit"));
        }
        let temporary = directory.join(format!(
            "journal-{}-{}.tmp",
            std::process::id(),
            super::Uuid::new_v4()
        ));
        let write = (|| -> std::io::Result<()> {
            let mut file = std::fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .mode(0o600)
                .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC)
                .open(&temporary)?;
            file.write_all(&bytes)?;
            file.sync_all()?;
            std::fs::rename(&temporary, &path)?;
            std::fs::File::open(&directory)?.sync_all()
        })();
        if write.is_err() {
            let _ = std::fs::remove_file(&temporary);
            return Err(desktop_error("agent_desk_journal_write_failed"));
        }
        Ok(())
    }
    fn recover_desk(&mut self) {
        use std::io::Read;
        if !crate::AGENT_DESK_RELEASE_AVAILABLE || self.acquire_desk_journal().is_err() {
            return;
        }
        if !desk_journal_path().exists() {
            return;
        }
        let result = (|| -> Result<Vec<DeskJournalEntry>, EngineError> {
            let file = desk_safe_file(&desk_journal_path())?;
            if file
                .metadata()
                .map_err(|_| desktop_error("agent_desk_journal_unavailable"))?
                .len()
                > 2 * 1024 * 1024
            {
                return Err(desktop_error("agent_desk_journal_limit"));
            }
            let mut bytes = Vec::new();
            file.take(2 * 1024 * 1024 + 1)
                .read_to_end(&mut bytes)
                .map_err(|_| desktop_error("agent_desk_journal_read_failed"))?;
            let journal: DeskJournal = serde_json::from_slice(&bytes)
                .map_err(|_| desktop_error("agent_desk_journal_invalid"))?;
            if journal.version != 1 || journal.entries.len() > 4096 {
                return Err(desktop_error("agent_desk_journal_invalid"));
            }
            Ok(journal.entries)
        })();
        let entries = match result {
            Ok(entries) => entries,
            Err(error) => {
                self.desk.journal_dirty = true;
                self.desk.last_recovery =
                    Some(json!({"completed":false,"error":error.to_string()}));
                return;
            }
        };
        self.desk.last_recovery = None;
        self.desk.recovery_pending = entries;
        if !permissions().accessibility {
            self.desk.last_recovery = Some(
                json!({"completed":false,"reason":"accessibility_permission_required","pending":self.desk.recovery_pending.len()}),
            );
            return;
        }
        let control = RequestControl::with_timeout(Duration::from_secs(5))
            .with_input_wait(Duration::from_secs(3));
        let _lock = match super::action_lock::ActionLock::acquire_controlled(&control) {
            Ok(lock) => lock,
            Err(error) => {
                self.desk.last_recovery = Some(
                    json!({"completed":false,"reason":error.code(),"pending":self.desk.recovery_pending.len()}),
                );
                return;
            }
        };
        let mut pending = Vec::new();
        let mut results = Vec::new();
        for entry in std::mem::take(&mut self.desk.recovery_pending) {
            if entry.pid <= 0
                || entry.window_id == 0
                || !system_finite(entry.original)
                || !entry.launched_at.is_finite()
            {
                pending.push(entry);
                continue;
            }
            let Some(app) = system_native_application(entry.pid)
                .as_deref()
                .and_then(application)
            else {
                // A stale AppKit lookup alone does not establish that a process exited.
                if process_missing(entry.pid) {
                    results.push(json!({"windowId":entry.window_id,"dropped":"process_exited"}));
                } else {
                    pending.push(entry);
                }
                continue;
            };
            let Ok(identity) = desktop_process_identity(&app) else {
                pending.push(entry);
                continue;
            };
            if identity.app.bundle_id != entry.bundle_id
                || identity.executable != entry.executable
                || identity.launched_at != entry.launched_at
            {
                results
                    .push(json!({"windowId":entry.window_id,"dropped":"process_identity_changed"}));
                continue;
            }
            let Ok((rows, elements, false)) = system_windows(entry.pid, &control) else {
                pending.push(entry);
                continue;
            };
            let matches = rows
                .into_iter()
                .zip(elements)
                .filter(|(row, element)| {
                    topology_window_id(element).or(row.window_id) == Some(entry.window_id)
                })
                .collect::<Vec<_>>();
            if matches.is_empty() {
                if !desk_window_owner(entry.window_id).is_ok_and(|owner| owner.is_none()) {
                    pending.push(entry);
                } else {
                    results.push(json!({"windowId":entry.window_id,"dropped":"window_closed"}));
                }
                continue;
            }
            if matches.len() != 1 {
                pending.push(entry);
                continue;
            }
            let restored = desk_apply_frame(
                &matches[0].1,
                desk_restore_destination(entry.original, None),
            )
            .is_ok_and(|frame| {
                system_bounds_equal(frame, desk_restore_destination(entry.original, None))
            });
            results.push(json!({"windowId":entry.window_id,"restored":restored}));
            if !restored {
                pending.push(entry);
            }
        }
        self.desk.recovery_pending = pending;
        let persisted = self.write_desk_journal().is_ok();
        self.desk.last_recovery = Some(
            json!({"completed":self.desk.recovery_pending.is_empty()&&persisted,"pending":self.desk.recovery_pending.len(),"windows":results,"journalPersisted":persisted}),
        );
    }
}
