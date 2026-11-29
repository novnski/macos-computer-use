//! Interoperate with the coordinator's cross-worktree directory lease.
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::{
    env, fs,
    io::{self, Read, Write},
    os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt},
    path::{Path, PathBuf},
};

struct Owned {
    directory: PathBuf,
    identity: (u64, u64),
    token: String,
}
pub(super) struct Lease {
    owned: Option<Owned>,
    pub token: String,
}
fn identity(path: &Path) -> Option<(u64, u64)> {
    fs::symlink_metadata(path)
        .ok()
        .filter(|m| m.is_dir())
        .map(|m| (m.dev(), m.ino()))
}
fn owner(dir: &Path) -> Option<Value> {
    identity(dir)?;
    let file = fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(dir.join("owner.json"))
        .ok()?;
    let meta = file.metadata().ok()?;
    if !meta.is_file() || meta.len() > 1 << 20 {
        return None;
    }
    serde_json::from_reader(file.take((1 << 20) + 1)).ok()
}
impl Lease {
    pub fn acquire(label: &str) -> Result<Self> {
        let state = env::home_dir()
            .context("missing home directory")?
            .join("Library/Caches/mcu-vm");
        fs::create_dir_all(&state)?;
        let directory = state.join("workflow.lock");
        match fs::DirBuilder::new().mode(0o700).create(&directory) {
            Ok(()) => {}
            Err(err) if err.kind() == io::ErrorKind::AlreadyExists => {
                let held = owner(&directory);
                if let Some(v) = held.as_ref()
                    && let Some(pid) = v["pid"]
                        .as_i64()
                        .and_then(|n| i32::try_from(n).ok())
                        .filter(|n| *n > 1)
                    && let Some(token) = v["token"].as_str().filter(|s| !s.is_empty())
                    && env::var("MCU_VM_LEASE").as_deref() == Ok(token)
                    && unsafe { libc::kill(pid, 0) } == 0
                {
                    return Ok(Self {
                        owned: None,
                        token: token.into(),
                    });
                }
                let who = held
                    .as_ref()
                    .and_then(|v| {
                        Some(format!(
                            "PID {}: {}",
                            v["pid"].as_i64()?,
                            v["label"].as_str()?
                        ))
                    })
                    .unwrap_or_else(|| "another starting job".into());
                anyhow::bail!(
                    "VM workflow is owned by {who}. If it crashed, stop its guest and run bun run vm recover."
                );
            }
            Err(err) => return Err(err).context("creating VM workflow lease"),
        }
        let id = identity(&directory).context("VM lease directory changed")?;
        let write = (|| -> Result<Self> {
            let mut random = [0u8; 16];
            fs::File::open("/dev/urandom")?.read_exact(&mut random)?;
            random[6] = (random[6] & 0x0f) | 0x40;
            random[8] = (random[8] & 0x3f) | 0x80;
            let h = hex::encode(random);
            let token = format!(
                "{}-{}-{}-{}-{}",
                &h[..8],
                &h[8..12],
                &h[12..16],
                &h[16..20],
                &h[20..]
            );
            let record = json!({"pid":std::process::id(),"label":label,"startedAt":chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis,true),"token":token});
            let mut tmp = tempfile::NamedTempFile::new_in(&directory)?;
            tmp.write_all(&serde_json::to_vec(&record)?)?;
            ensure!(
                identity(&directory) == Some(id),
                "VM lease directory changed"
            );
            tmp.persist_noclobber(directory.join("owner.json"))?;
            Ok(Self {
                owned: Some(Owned {
                    directory: directory.clone(),
                    identity: id,
                    token: token.clone(),
                }),
                token,
            })
        })();
        if write.is_err() && identity(&directory) == Some(id) {
            let _ = fs::remove_dir(&directory);
        }
        write
    }
    pub fn verify(&self) -> Result<()> {
        let dir = if let Some(o) = &self.owned {
            ensure!(
                identity(&o.directory) == Some(o.identity),
                "VM workflow ownership changed"
            );
            o.directory.clone()
        } else {
            env::home_dir()
                .context("missing home directory")?
                .join("Library/Caches/mcu-vm/workflow.lock")
        };
        let held = owner(&dir).context("VM workflow ownership changed")?;
        let pid = held["pid"]
            .as_i64()
            .and_then(|n| i32::try_from(n).ok())
            .filter(|n| *n > 1)
            .context("invalid VM owner")?;
        ensure!(
            held["token"].as_str() == Some(&self.token) && unsafe { libc::kill(pid, 0) } == 0,
            "VM workflow ownership changed"
        );
        Ok(())
    }
}
impl Drop for Lease {
    fn drop(&mut self) {
        if let Some(o) = self.owned.take()
            && identity(&o.directory) == Some(o.identity)
            && owner(&o.directory).is_some_and(|v| v["token"].as_str() == Some(&o.token))
            && fs::remove_file(o.directory.join("owner.json")).is_ok()
        {
            let _ = fs::remove_dir(o.directory);
        }
    }
}
