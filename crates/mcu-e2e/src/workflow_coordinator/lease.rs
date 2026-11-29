//! The suite's own workflow owner. It writes the record the coordinator reads, so the
//! live-owner refusals are judged against a lease the commands under test did not create.
use anyhow::{Context, Result, bail, ensure};
use serde::{Deserialize, Serialize};
use std::{
    env, fs,
    io::{self, Read, Write},
    os::unix::fs::MetadataExt,
    path::{Path, PathBuf},
};

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Owner {
    pid: i32,
    token: String,
    label: String,
    started_at: String,
}

pub(super) struct Lease {
    directory: PathBuf,
    /// Present only while this process created the lock directory.
    created: Option<(u64, u64)>,
    pub token: String,
    pub pid: i32,
}

fn identity(path: &Path) -> Option<(u64, u64)> {
    fs::symlink_metadata(path)
        .ok()
        .filter(|m| m.is_dir())
        .map(|m| (m.dev(), m.ino()))
}

fn owner(directory: &Path) -> Option<Owner> {
    serde_json::from_slice(&fs::read(directory.join("owner.json")).ok()?).ok()
}

fn token() -> Result<String> {
    let mut random = [0u8; 16];
    fs::File::open("/dev/urandom")?.read_exact(&mut random)?;
    random[6] = (random[6] & 0x0f) | 0x40;
    random[8] = (random[8] & 0x3f) | 0x80;
    let hex: String = random.iter().map(|b| format!("{b:02x}")).collect();
    Ok(format!(
        "{}-{}-{}-{}-{}",
        &hex[..8],
        &hex[8..12],
        &hex[12..16],
        &hex[16..20],
        &hex[20..]
    ))
}

impl Lease {
    /// Same admission as the coordinator: inherit a live owner whose token this process was
    /// given, otherwise create the lock or refuse with the coordinator's wording.
    pub fn acquire(label: &str) -> Result<Self> {
        let state = env::home_dir()
            .context("missing home directory")?
            .join("Library/Caches/mcu-vm");
        fs::create_dir_all(&state)?;
        let directory = state.join("workflow.lock");
        let held = owner(&directory);
        if let Some(held) = &held
            && !held.token.is_empty()
            && env::var("MCU_VM_LEASE").as_deref() == Ok(held.token.as_str())
            && held.pid > 1
            && unsafe { libc::kill(held.pid, 0) } == 0
        {
            return Ok(Self {
                directory,
                created: None,
                token: held.token.clone(),
                pid: held.pid,
            });
        }
        match fs::create_dir(&directory) {
            Ok(()) => {}
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {
                let who = held.map_or_else(
                    || "another starting job".into(),
                    |held| format!("PID {}: {}", held.pid, held.label),
                );
                bail!(
                    "VM workflow is owned by {who}. If it crashed, stop its guest and run bun run vm recover."
                );
            }
            Err(error) => return Err(error).context("creating the VM workflow lease"),
        }
        let mut lease = Self {
            created: identity(&directory),
            directory,
            token: token()?,
            pid: i32::try_from(std::process::id())?,
        };
        let record = Owner {
            pid: lease.pid,
            token: lease.token.clone(),
            label: label.into(),
            started_at: chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
        };
        // A failed write still leaves `lease` to remove the directory it just created.
        let write = (|| -> Result<()> {
            let mut file = tempfile::NamedTempFile::new_in(&lease.directory)?;
            file.write_all(&serde_json::to_vec(&record)?)?;
            file.persist_noclobber(lease.directory.join("owner.json"))?;
            Ok(())
        })();
        if let Err(error) = write {
            let _ = fs::remove_dir(&lease.directory);
            lease.created = None;
            return Err(error).context("recording the VM workflow owner");
        }
        Ok(lease)
    }

    /// Independent read after a refused command: the lock still names this owner.
    pub fn verify(&self, after: &str) -> Result<()> {
        let held = owner(&self.directory)
            .with_context(|| format!("{after} removed or damaged the workflow lease"))?;
        ensure!(
            held.token == self.token
                && held.pid == self.pid
                && (self.created.is_none() || identity(&self.directory) == self.created),
            "{after} replaced the workflow owner with PID {}: {}",
            held.pid,
            held.label
        );
        Ok(())
    }

    fn remove(&mut self) -> Result<()> {
        let Some(created) = self.created.take() else {
            return Ok(());
        };
        // Another owner's lock is never removed, matching the coordinator's exit handler.
        if identity(&self.directory) != Some(created)
            || owner(&self.directory).is_none_or(|held| held.token != self.token)
        {
            bail!("the workflow lease changed owner before release");
        }
        fs::remove_file(self.directory.join("owner.json"))?;
        fs::remove_dir(&self.directory)?;
        Ok(())
    }

    /// Release on the passing path, where a leftover lock is a suite failure.
    pub fn release(mut self) -> Result<()> {
        let created = self.created.is_some();
        self.remove().context("releasing the VM workflow lease")?;
        ensure!(
            !created || fs::symlink_metadata(&self.directory).is_err(),
            "the workflow lease survived its release"
        );
        Ok(())
    }
}

impl Drop for Lease {
    fn drop(&mut self) {
        let _ = self.remove();
    }
}
