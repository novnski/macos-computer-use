//! The per-run socket directory: short enough for `sockaddr_un`, private, removed once.
use super::support::checked;
use anyhow::{Result, bail, ensure};
use serde_json::{Value, json};
use std::{
    env, fs,
    io::{self, Write},
    os::unix::fs::OpenOptionsExt,
    path::{Path, PathBuf},
    process::Command,
    time::Duration,
};

/// macOS limits a Unix socket path to 104 bytes including its NUL.
const SOCKET_LIMIT: usize = 103;

/// A private directory for this run's socket, short enough for `sockaddr_un`.
pub(super) struct SocketDirectory {
    path: PathBuf,
    root: PathBuf,
    result: Option<Value>,
}
impl SocketDirectory {
    pub fn create(root: &Path) -> Result<Self> {
        let temporary = ["TMPDIR", "TMP", "TEMP"]
            .iter()
            .find_map(|name| env::var_os(name).filter(|value| !value.is_empty()))
            .map_or_else(|| PathBuf::from("/tmp"), PathBuf::from);
        for candidate in [temporary.as_path(), Path::new("/tmp")] {
            let base = candidate.canonicalize()?;
            if base
                .join("mcu-XXXXXX/gateway/ipc.sock.lock")
                .as_os_str()
                .len()
                > SOCKET_LIMIT
            {
                continue;
            }
            let path = tempfile::Builder::new()
                .prefix("mcu-")
                .rand_bytes(6)
                .tempdir_in(base)?
                .keep();
            return Ok(Self {
                path,
                root: root.to_owned(),
                result: None,
            });
        }
        bail!(
            "No temporary directory leaves room for a {SOCKET_LIMIT}-byte Unix socket path ($TMPDIR is {})",
            temporary.display()
        )
    }

    pub fn socket(&self, name: &str) -> Result<PathBuf> {
        let path = self.path.join(name);
        ensure!(
            path.as_os_str().len() + ".lock".len() <= SOCKET_LIMIT,
            "Socket path too long for macOS: {}",
            path.display()
        );
        Ok(path)
    }

    /// Runs once. A worker still serving this run's directory is ended, a private engine
    /// endpoint that this suite never creates is left untouched and reported, and only then is
    /// the directory removed.
    pub fn cleanup(&mut self) -> Value {
        if let Some(done) = &self.result {
            return done.clone();
        }
        let mut pending = Vec::new();
        let mut ended = Vec::new();
        let daemon = format!("--daemon {}/", self.path.display());
        if let Ok(listing) = checked(
            Command::new("/bin/ps").args(["-axo", "pid=,command="]),
            Duration::from_secs(10),
        ) {
            for line in listing.lines() {
                let Some((pid, command)) = line.trim_start().split_once(char::is_whitespace) else {
                    continue;
                };
                let product = command.contains("/Contents/MacOS/macos-computer-use-worker ")
                    || command.contains("/Contents/MacOS/mcu-server ");
                if let Ok(pid) = pid.parse::<i32>()
                    && pid > 1
                    && product
                    && command.contains(&daemon)
                    && unsafe { libc::kill(pid, libc::SIGTERM) } == 0
                {
                    ended.push(pid);
                }
            }
        }
        match fs::read_dir(&self.path) {
            Ok(entries) => {
                for name in entries.flatten().map(|entry| entry.file_name()) {
                    if name.to_string_lossy().ends_with(".engine") {
                        pending.push(json!({
                            "socket": self.path.join(&name),
                            "reason": "A private engine endpoint appeared in this run's socket directory; left untouched",
                        }));
                    }
                }
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => pending.push(json!({"socket": self.path, "reason": error.to_string()})),
        }
        if pending.is_empty()
            && let Err(error) = fs::remove_dir_all(&self.path)
            && error.kind() != io::ErrorKind::NotFound
        {
            pending.push(json!({"socket": self.path, "reason": error.to_string()}));
        }
        let mut result = json!({
            "outcome": if pending.is_empty() { "passed" } else { "failed" },
            "directory": self.path,
            "endedWorkers": ended,
            "engines": [],
            "pending": pending,
        });
        if result["outcome"] == "failed" {
            result["cleanup"] = json!("private engine stop was not confirmed");
            let receipt = self.root.join(format!(
                "artifacts/socket-cleanup-{}.json",
                std::process::id()
            ));
            result["artifact"] = json!(receipt);
            let written = fs::OpenOptions::new()
                .write(true)
                .create(true)
                .truncate(true)
                .mode(0o600)
                .open(&receipt)
                .and_then(|mut file| file.write_all(format!("{result:#}").as_bytes()));
            if let Err(error) = written
                && let Some(rows) = result["pending"].as_array_mut()
            {
                rows.push(
                    json!({"socket": self.path, "reason": format!("Cleanup receipt: {error}")}),
                );
            }
        }
        self.result = Some(result.clone());
        result
    }
}
impl Drop for SocketDirectory {
    fn drop(&mut self) {
        if self.result.is_none() {
            let result = self.cleanup();
            if result["outcome"] == "failed" {
                eprintln!("{result}");
            }
        }
    }
}
