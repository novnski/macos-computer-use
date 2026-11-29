//! Own the private app host and its real stdio MCP clients for operator E2Es.
use crate::{guest, mcp::Mcp};
use anyhow::{Context, Result, ensure};
use serde_json::Value;
use std::{
    env, fs,
    os::unix::fs::{DirBuilderExt, MetadataExt, PermissionsExt},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    thread,
    time::{Duration, Instant},
};

#[derive(Clone, Copy, PartialEq)]
pub(super) enum Suite {
    ForegroundPolicy,
    OperatorState,
}
impl Suite {
    pub fn name(self) -> &'static str {
        match self {
            Self::ForegroundPolicy => "rust-foreground-policy",
            Self::OperatorState => "rust-operator-state",
        }
    }
    fn telemetry(self, command: &mut Command) {
        let task = match self {
            Self::ForegroundPolicy => "persistent-foreground-policy",
            Self::OperatorState => "shared-operator-state",
        };
        command
            .env("MACOS_COMPUTER_USE_RUN_ID", format!("{}-e2e", self.name()))
            .env("MACOS_COMPUTER_USE_SUITE", self.name())
            .env("MACOS_COMPUTER_USE_TASK_ID", task)
            .env("MACOS_COMPUTER_USE_EPISODE_ID", "single");
    }
    pub fn workspace(self, root: &Path) -> Result<PathBuf> {
        guest::require_vm(self.name())?;
        let dir = guest::artifact_dir(root, self.name())?;
        let private = dir.join("private");
        fs::DirBuilder::new().mode(0o700).create(&private)?;
        fs::set_permissions(&private, fs::Permissions::from_mode(0o700))?;
        ensure!(
            private.canonicalize()? == private
                && fs::metadata(&private)?.uid() == unsafe { libc::geteuid() },
            "expected private guest directory"
        );
        Ok(dir)
    }
}
pub(super) fn until<T>(label: &str, mut read: impl FnMut() -> Result<Option<T>>) -> Result<T> {
    let end = Instant::now() + Duration::from_secs(5);
    loop {
        if let Some(v) = read()? {
            return Ok(v);
        }
        ensure!(Instant::now() < end, "timed out waiting for {label}");
        thread::sleep(Duration::from_millis(20));
    }
}
pub(super) fn operator_command(dir: &Path, value: Value) -> Result<()> {
    let path = dir.join("operator-command.json");
    let temp = path.with_extension("json.tmp");
    let mut data = serde_json::to_vec(&value)?;
    data.push(b'\n');
    fs::write(&temp, data)?;
    fs::rename(temp, &path)?;
    until("operator command ingestion", || {
        Ok((!path.try_exists()?).then_some(()))
    })
}
pub(super) fn tool(client: &mut Mcp, name: &str, args: Value) -> Result<Value> {
    client
        .tool(name, args)?
        .get("result")
        .cloned()
        .with_context(|| format!("{name} protocol error"))
}
pub(super) struct Host<'a> {
    root: &'a Path,
    dir: &'a Path,
    suite: Suite,
    child: Child,
    stop: PathBuf,
    stderr: Vec<PathBuf>,
}
impl<'a> Host<'a> {
    pub fn start(
        root: &'a Path,
        dir: &'a Path,
        binary: &Path,
        suite: Suite,
        suffix: &str,
    ) -> Result<Self> {
        let socket = dir.join("engine.sock");
        let ready = dir.join(format!("ready{suffix}"));
        let stop = dir.join(format!("stop{suffix}"));
        let err = dir.join(format!("host{suffix}.stderr"));
        let mut cmd = Command::new(binary);
        suite.telemetry(&mut cmd);
        if suite == Suite::ForegroundPolicy {
            cmd.env(
                "MACOS_COMPUTER_USE_FOREGROUND_POLICY_FILE",
                dir.join("foreground-policy.json"),
            );
        }
        cmd.arg("--engine-host")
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
            .env("MACOS_COMPUTER_USE_STOP_FILE", &stop)
            .env(
                "MACOS_COMPUTER_USE_OPERATOR_CONTROL_FILE",
                dir.join("operator-command.json"),
            )
            .env("MACOS_COMPUTER_USE_TRACE_FILE", dir.join("app-trace.jsonl"))
            .env("MACOS_COMPUTER_USE_LOG_STDERR", "0")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(fs::File::create(&err)?);
        let mut host = Self {
            root,
            dir,
            suite,
            child: cmd.spawn()?,
            stop,
            stderr: vec![err],
        };
        until("operator host readiness", || {
            ensure!(
                host.child.try_wait()?.is_none(),
                "app exited before readiness; see {}",
                host.stderr[0].display()
            );
            Ok((ready.try_exists()? && socket.try_exists()?).then_some(()))
        })?;
        Ok(host)
    }
    pub fn connect(&mut self, session: &str, client_name: &str, stderr_name: &str) -> Result<Mcp> {
        let err = self.dir.join(stderr_name);
        let mut cmd = Command::new(self.root.join("dist/mcu-server"));
        if self.suite == Suite::OperatorState {
            self.suite.telemetry(&mut cmd);
        }
        cmd.current_dir(self.root)
            .env("MACOS_COMPUTER_USE_MIGRATION_PROBE", "1")
            .env("MACOS_COMPUTER_USE_RUST_CONNECTED_SERVER", "0")
            .env(
                "MACOS_COMPUTER_USE_ENGINE_SOCKET",
                self.dir.join("engine.sock"),
            )
            .env("MACOS_COMPUTER_USE_ENGINE_SESSION_ID", session)
            .env(
                "MACOS_COMPUTER_USE_TRACE_FILE",
                self.dir.join(format!("{session}-trace.jsonl")),
            )
            .env("MACOS_COMPUTER_USE_LOG_STDERR", "0")
            .stderr(fs::File::create(&err)?);
        self.stderr.push(err);
        let mut client = Mcp::spawn(&mut cmd)?;
        drop(cmd);
        client.set_request_timeout(Duration::from_secs(30))?;
        client.initialize(client_name)?;
        Ok(client)
    }
    pub fn stop(mut self) -> Result<()> {
        fs::write(&self.stop, b"stop\n")?;
        let status = until("operator host shutdown", || Ok(self.child.try_wait()?))?;
        ensure!(
            status.success() && !self.dir.join("engine.sock").try_exists()?,
            "host shutdown failed or socket remained: {status}"
        );
        for file in &self.stderr {
            ensure!(
                fs::metadata(file)?.len() == 0,
                "unexpected stderr in {}",
                file.display()
            );
        }
        Ok(())
    }
}
impl Drop for Host<'_> {
    fn drop(&mut self) {
        if matches!(self.child.try_wait(), Ok(Some(_))) {
            return;
        }
        let _ = fs::write(&self.stop, b"stop\n");
        let end = Instant::now() + Duration::from_secs(1);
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
pub(super) fn trace(dir: &Path) -> Result<Vec<Value>> {
    Ok(fs::read_to_string(dir.join("app-trace.jsonl"))?
        .lines()
        .filter(|s| !s.is_empty())
        .map(serde_json::from_str)
        .collect::<serde_json::Result<_>>()?)
}
