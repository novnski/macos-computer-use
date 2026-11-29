//! The private engine host and its probe server, launched with the frozen suite environment.
use super::{SUITE, eventually};
use crate::mcp::Mcp;
use anyhow::{Context, Result, ensure};
use std::{
    env, fs,
    os::unix::fs::{DirBuilderExt, MetadataExt, PermissionsExt},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    thread,
    time::{Duration, Instant},
};

/// The owner-only directory that holds the engine socket, control files, traces and stderr.
pub(super) fn private_directory(dir: &Path) -> Result<PathBuf> {
    let private = dir.join("private");
    fs::DirBuilder::new().mode(0o700).create(&private)?;
    fs::set_permissions(&private, fs::Permissions::from_mode(0o700))?;
    let metadata = fs::metadata(&private)?;
    ensure!(
        private.is_absolute()
            && private.canonicalize()? == private
            && metadata.is_dir()
            && metadata.uid() == unsafe { libc::geteuid() }
            && metadata.mode() & 0o077 == 0,
        "expected an owned private guest directory"
    );
    Ok(private)
}

fn label(command: &mut Command) {
    command
        .env("MACOS_COMPUTER_USE_RUN_ID", format!("{SUITE}-e2e"))
        .env("MACOS_COMPUTER_USE_SUITE", SUITE)
        .env("MACOS_COMPUTER_USE_TASK_ID", "slider-drag-effect")
        .env("MACOS_COMPUTER_USE_EPISODE_ID", "single");
}

pub(super) struct Host {
    child: Child,
    private: PathBuf,
}
impl Host {
    pub fn start(root: &Path, private: &Path, binary: &Path) -> Result<Self> {
        let socket = private.join("engine.sock");
        let ready = private.join("ready");
        let mut command = Command::new(binary);
        label(&mut command);
        command
            .arg("--engine-host")
            .current_dir(root)
            .env("MACOS_COMPUTER_USE_PRIVATE_ENGINE", "1")
            .env("MACOS_COMPUTER_USE_PRIVATE_ENGINE_MODE", "engine-host")
            .env("MACOS_COMPUTER_USE_E2E_TEST_GRANTS", "1")
            .env("MACOS_COMPUTER_USE_RUST_APP_PREVIEW", "1")
            .env(
                "MACOS_COMPUTER_USE_MIGRATION_SETTINGS_DOMAIN",
                env::var_os("MACOS_COMPUTER_USE_MIGRATION_SETTINGS_DOMAIN")
                    .unwrap_or_else(|| "dev.novnski.macos-computer-use.worker.e2e".into()),
            )
            .env("MACOS_COMPUTER_USE_ENGINE_SOCKET", &socket)
            .env("MACOS_COMPUTER_USE_READY_FILE", &ready)
            .env("MACOS_COMPUTER_USE_STOP_FILE", private.join("stop"))
            .env(
                "MACOS_COMPUTER_USE_TRACE_FILE",
                private.join("app-trace.jsonl"),
            )
            .env("MACOS_COMPUTER_USE_LOG_STDERR", "0")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(fs::File::create(private.join("host.stderr"))?);
        let mut host = Self {
            child: command.spawn()?,
            private: private.to_owned(),
        };
        eventually("slider host readiness", 10_000, || {
            ensure!(
                host.child.try_wait()?.is_none(),
                "app exited before readiness; see {}",
                host.private.join("host.stderr").display()
            );
            Ok((ready.try_exists()? && socket.try_exists()?).then_some(()))
        })?;
        Ok(host)
    }

    /// One real stdio server session bound to this host's socket.
    pub fn connect(&self, root: &Path) -> Result<Mcp> {
        let mut command = Command::new(root.join("dist/mcu-server"));
        label(&mut command);
        command
            .current_dir(root)
            .env("MACOS_COMPUTER_USE_MIGRATION_PROBE", "1")
            .env("MACOS_COMPUTER_USE_RUST_CONNECTED_SERVER", "0")
            .env(
                "MACOS_COMPUTER_USE_ENGINE_SOCKET",
                self.private.join("engine.sock"),
            )
            .env(
                "MACOS_COMPUTER_USE_ENGINE_SESSION_ID",
                "drag-slider-session",
            )
            .env(
                "MACOS_COMPUTER_USE_TRACE_FILE",
                self.private.join("server-trace.jsonl"),
            )
            .env("MACOS_COMPUTER_USE_LOG_STDERR", "0")
            .stderr(fs::File::create(self.private.join("server.stderr"))?);
        let mut client = Mcp::spawn(&mut command)?;
        // Command retains the child-side sockets. Release them so an exited server reads as EOF.
        drop(command);
        client.set_request_timeout(Duration::from_secs(30))?;
        client.initialize(SUITE)?;
        Ok(client)
    }

    /// Ask the host to stop and return its exit code.
    pub fn stop(&mut self) -> Result<i32> {
        fs::write(self.private.join("stop"), b"stop\n")?;
        let end = Instant::now() + Duration::from_secs(5);
        loop {
            if let Some(status) = self.child.try_wait()? {
                return status.code().context("slider host was killed by a signal");
            }
            ensure!(Instant::now() < end, "slider host did not exit");
            thread::sleep(Duration::from_millis(20));
        }
    }
}
impl Drop for Host {
    fn drop(&mut self) {
        if matches!(self.child.try_wait(), Ok(Some(_))) {
            return;
        }
        unsafe { libc::kill(self.child.id() as i32, libc::SIGTERM) };
        let end = Instant::now() + Duration::from_secs(2);
        while Instant::now() < end {
            if matches!(self.child.try_wait(), Ok(Some(_))) {
                return;
            }
            thread::sleep(Duration::from_millis(20));
        }
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}
