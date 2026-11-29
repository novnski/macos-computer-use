//! Guest-only AppKit fixtures for native Accessibility probe suites.
use crate::{ax_preferences::Preferences, guest, mcp::Mcp};
use anyhow::{Context, Result, bail, ensure};
use regex::Regex;
use serde_json::{Value, json};
use std::{
    fs, io,
    os::unix::{ffi::OsStrExt, fs::DirBuilderExt},
    path::{Path, PathBuf},
    process::Command,
    thread,
    time::{Duration, Instant},
};

pub(super) const BATCH: &str = "dev.novnski.macos-computer-use.fixture.batch";
const BUDGET: &str = "dev.novnski.macos-computer-use.fixture.rust-read-budget";
fn checked(c: &mut Command) -> Result<String> {
    let out = c
        .output()
        .with_context(|| format!("start {}", c.get_program().to_string_lossy()))?;
    ensure!(
        out.status.success(),
        "{:?}: {}: {}",
        c.get_program(),
        out.status,
        String::from_utf8_lossy(&out.stderr).trim()
    );
    Ok(String::from_utf8_lossy(&out.stdout).into_owned())
}
fn front() -> Result<(String, u32)> {
    let asn = checked(Command::new("/usr/bin/lsappinfo").arg("front"))?;
    let normalized = Regex::new(r"(?i)^ASN:0x([0-9a-f]+)-([0-9a-f]+):$")?
        .replace(asn.trim(), "ASN:0x${1}-0x${2}:");
    let field = |f: &str| {
        checked(Command::new("/usr/bin/lsappinfo").args(["info", "-only", f, &normalized]))
    };
    let b = field("bundleid")?;
    let p = field("pid")?;
    let bundle = Regex::new(r#"(?:bundleID|"CFBundleIdentifier")\s*=\s*"([^"]*)""#)?
        .captures(&b)
        .context("no frontmost bundle")?[1]
        .to_owned();
    let pid = Regex::new(r#""?pid"?\s*=\s*(\d+)"#)?
        .captures(&p)
        .context("no frontmost PID")?[1]
        .parse()?;
    Ok((bundle, pid))
}
pub(super) struct Lab {
    pub dir: PathBuf,
    pub pid: i32,
    pub bundle: &'static str,
    peer: Option<Mcp>,
    state: PathBuf,
    binary: PathBuf,
    front: (String, u32),
    stopped: bool,
    preferences: Option<Preferences>,
}

fn matches_pid(pid: i32, binary: &Path) -> bool {
    if pid <= 1 {
        return false;
    }
    let mut buf = [0u8; 4096];
    // libproc identifies this exact per-run executable before any signal is sent.
    let n = unsafe { libc::proc_pidpath(pid, buf.as_mut_ptr().cast(), buf.len() as u32) };
    n > 0
        && buf
            .get(..n as usize)
            .is_some_and(|b| binary.as_os_str().as_bytes() == b.strip_suffix(&[0]).unwrap_or(b))
}
fn owned_pids(binary: &Path) -> Result<Vec<i32>> {
    Ok(checked(Command::new("/bin/ps").args(["-axo", "pid="]))?
        .split_whitespace()
        .filter_map(|s| s.parse().ok())
        .filter(|pid| matches_pid(*pid, binary))
        .collect())
}
#[derive(Clone, Copy, PartialEq)]
pub(super) enum Fixture {
    Batch,
    ReadBudget,
    NativeActions,
    ProtectedTarget,
    Finance,
}
impl Lab {
    fn launch(
        root: &Path,
        dir: PathBuf,
        suite: &str,
        task: &str,
        fixture: Fixture,
    ) -> Result<Self> {
        let (name, exe, source, bundle) = match fixture {
            Fixture::ProtectedTarget => (
                "Protected Target Fixture",
                "SecurityAgent",
                "e2e/RustReadBudgetFixture.swift",
                "dev.novnski.macos-computer-use.fixture.protected-fallback",
            ),
            Fixture::Finance => (
                "Batch Fixture",
                "batch-fixture",
                "e2e/BatchFixture.swift",
                "dev.novnski.macos-computer-use.category-finance",
            ),
            Fixture::ReadBudget => (
                "Rust Read Budget Fixture",
                "rust-read-budget-fixture",
                "e2e/RustReadBudgetFixture.swift",
                BUDGET,
            ),
            Fixture::Batch => (
                "Batch Fixture",
                "batch-fixture",
                "e2e/BatchFixture.swift",
                BATCH,
            ),
            Fixture::NativeActions => (
                "Native Actions Fixture",
                "native-actions-fixture",
                "e2e/NativeActionsFixture.swift",
                "dev.novnski.macos-computer-use.fixture.native-actions",
            ),
        };
        let app = dir.join(format!("{name}.app"));
        let mac = app.join("Contents/MacOS");
        fs::create_dir_all(&mac)?;
        let binary = mac.join(exe);
        let private = dir.join("private");
        fs::DirBuilder::new().mode(0o700).create(&private)?;
        let mut compiler = Command::new("/usr/bin/xcrun");
        compiler
            .current_dir(root)
            .args(["swiftc", "-swift-version", "5", "-framework", "AppKit"]);
        if fixture == Fixture::NativeActions {
            compiler.args(["-framework", "WebKit"]);
        }
        checked(compiler.arg(source).arg("-o").arg(&binary))?;
        let plist_extra = match fixture {
            Fixture::Batch => "<key>NSHighResolutionCapable</key><true/>",
            Fixture::Finance => {
                "<key>LSApplicationCategoryType</key><string>public.app-category.finance</string>"
            }
            _ => "",
        };
        fs::write(
            app.join("Contents/Info.plist"),
            format!(
                r#"<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>{bundle}</string><key>CFBundleName</key><string>{name}</string><key>CFBundleExecutable</key><string>{exe}</string><key>CFBundlePackageType</key><string>APPL</string>{plist_extra}</dict></plist>"#
            ),
        )?;
        checked(
            Command::new("/usr/bin/codesign")
                .args(["--force", "--sign", "-", "--timestamp=none"])
                .arg(&app),
        )?;
        checked(
            Command::new("/usr/bin/codesign")
                .args(["--verify", "--strict"])
                .arg(&app),
        )?;
        let client = format!("{suite}-e2e");
        let mut cmd = Command::new(root.join("dist/mcu-server"));
        cmd.current_dir(root)
            .env("MACOS_COMPUTER_USE_MIGRATION_PROBE", "1")
            .env("MACOS_COMPUTER_USE_RUST_CONNECTED_SERVER", "0")
            .env("MACOS_COMPUTER_USE_TRACE_FILE", private.join("trace.jsonl"))
            .env("MACOS_COMPUTER_USE_LOG_STDERR", "0")
            .env("MACOS_COMPUTER_USE_RUN_ID", &client)
            .env("MACOS_COMPUTER_USE_SUITE", suite)
            .env("MACOS_COMPUTER_USE_TASK_ID", task)
            .env("MACOS_COMPUTER_USE_EPISODE_ID", "single")
            .stderr(fs::File::create(private.join("server.stderr"))?);
        if suite == "rust-press" {
            cmd.env("MACOS_COMPUTER_USE_MIGRATION_OBSERVATION_TTL_MS", "750");
        }
        let preferences = if fixture == Fixture::Finance {
            let prefs = Preferences::blocked_app(&private, bundle)?;
            cmd.env("MACOS_COMPUTER_USE_MIGRATION_SETTINGS_DOMAIN", &prefs.name);
            Some(prefs)
        } else {
            None
        };
        let state = private.join("fixture.json");
        let mut lab = Self {
            front: front()?,
            peer: None,
            state,
            pid: 0,
            binary: binary.canonicalize()?,
            bundle,
            dir,
            stopped: false,
            preferences,
        };
        lab.mark("launching_fixture", suite)?;
        let mut launch = Command::new("/usr/bin/open");
        launch
            .args(["-g", "-n"])
            .arg(&app)
            .arg("--args")
            .arg(&lab.state);
        if fixture == Fixture::NativeActions {
            launch.arg("main");
        }
        checked(&mut launch)?;
        let s = lab.wait(
            15_000,
            |s| s["pid"].as_i64().is_some_and(|p| p > 1),
            "fixture launch",
        )?;
        lab.pid = i32::try_from(s["pid"].as_i64().unwrap())?;
        ensure!(
            matches_pid(lab.pid, &lab.binary),
            "fixture PID does not own the launched binary"
        );
        if fixture == Fixture::NativeActions {
            lab.command("focus prefilled")?;
            lab.wait(
                5000,
                |s| s["focus"] == "prefilled",
                "prefilled text field focus",
            )?;
        }
        lab.mark("connecting_server", suite)?;
        let mut peer = Mcp::spawn(&mut cmd)?;
        // Command retains its configured child-side sockets. Release them before
        // the handshake so an exited server produces EOF immediately.
        drop(cmd);
        peer.set_request_timeout(Duration::from_secs(30))?;
        peer.initialize(&client)?;
        lab.peer = Some(peer);
        lab.mark("server_connected", suite)?;
        Ok(lab)
    }
    pub fn mark(&self, step: &str, suite: &str) -> Result<()> {
        if suite == "rust-press" {
            let date = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
            fs::write(
                self.dir.join("progress.json"),
                serde_json::to_vec_pretty(&json!({"step":step,"at":date.trim()}))?,
            )?;
        }
        Ok(())
    }
    pub fn preferences(&mut self) -> Result<&mut Preferences> {
        self.preferences
            .as_mut()
            .context("missing fixture preference domain")
    }
    pub fn read(&self) -> Result<Value> {
        Ok(serde_json::from_slice(&fs::read(&self.state)?)?)
    }
    pub fn wait(&self, ms: u64, pred: impl Fn(&Value) -> bool, label: &str) -> Result<Value> {
        let end = Instant::now() + Duration::from_millis(ms);
        loop {
            match self.read() {
                Ok(v) if pred(&v) => return Ok(v),
                Ok(_) => (),
                Err(e)
                    if e.downcast_ref::<io::Error>()
                        .is_some_and(|e| e.kind() == io::ErrorKind::NotFound) => {}
                Err(e) => return Err(e),
            }
            ensure!(Instant::now() < end, "timed out waiting for {label}");
            thread::sleep(Duration::from_millis(25));
        }
    }
    fn command(&self, value: &str) -> Result<()> {
        use std::io::Write;
        let path = self.state.with_extension("json.cmd");
        // The fixture consumes the command as soon as the path appears.
        let mut file =
            tempfile::NamedTempFile::new_in(path.parent().context("missing fixture directory")?)?;
        file.write_all(value.as_bytes())?;
        file.persist(path)?;
        Ok(())
    }
    pub fn mode(&self, value: &str) -> Result<()> {
        self.command(&format!("{value}\n"))?;
        self.wait(3000, |v| v["mode"] == value, value)?;
        Ok(())
    }
    pub fn signal(&self, sig: i32) -> Result<()> {
        ensure!(
            matches_pid(self.pid, &self.binary),
            "owned fixture exited before signal"
        );
        if unsafe { libc::kill(self.pid, sig) } != 0 {
            bail!(io::Error::last_os_error());
        }
        Ok(())
    }
    pub fn focus_kept(&self) -> Result<()> {
        let after = front()?;
        if after.1 != self.front.1 {
            ensure!(
                ![
                    "dev.novnski.macos-computer-use",
                    "com.google.chrome.for.testing",
                    "org.chromium"
                ]
                .iter()
                .any(|p| after.0.starts_with(p)),
                "test app took foreground: {after:?}"
            );
        }
        Ok(())
    }
    pub fn peer(&mut self) -> Result<&mut Mcp> {
        self.peer.as_mut().context("probe server is closed")
    }
    pub fn tool(&mut self, name: &str, args: Value) -> Result<Value> {
        let reply = self.peer()?.tool(name, args)?;
        Ok(reply
            .get("result")
            .context("tool returned a protocol error")?
            .clone())
    }
    pub fn observe_raw(&mut self, limit: u32, depth: u32) -> Result<Value> {
        self.tool(
            "mcu_rust_observe",
            json!({"app":self.bundle,"limit":limit,"max_depth":depth}),
        )
    }
    pub fn observe(&mut self, limit: u32, depth: u32) -> Result<Value> {
        observation(&self.observe_raw(limit, depth)?)
    }
    fn stop_fixture(&mut self) -> Result<()> {
        if self.stopped {
            return Ok(());
        }
        let pids = if self.pid > 1 {
            vec![self.pid]
        } else {
            owned_pids(&self.binary)?
        };
        for pid in pids {
            if !matches_pid(pid, &self.binary) {
                continue;
            }
            unsafe {
                libc::kill(pid, libc::SIGCONT);
                libc::kill(pid, libc::SIGTERM);
            }
            let deadline = Instant::now() + Duration::from_secs(5);
            while matches_pid(pid, &self.binary) && Instant::now() < deadline {
                thread::sleep(Duration::from_millis(25));
            }
            if matches_pid(pid, &self.binary) {
                unsafe {
                    libc::kill(pid, libc::SIGKILL);
                }
                let end = Instant::now() + Duration::from_secs(2);
                while matches_pid(pid, &self.binary) {
                    ensure!(Instant::now() < end, "fixture did not stop");
                    thread::sleep(Duration::from_millis(25));
                }
            }
        }
        self.stopped = true;
        Ok(())
    }
    pub fn close(&mut self) -> Result<()> {
        let closed = self.peer.take().map(|mut p| p.close()).transpose();
        self.stop_fixture()?;
        closed?;
        ensure!(
            fs::metadata(self.dir.join("private/server.stderr"))?.len() == 0,
            "server stderr was not quiet"
        );
        Ok(())
    }
}
impl Drop for Lab {
    fn drop(&mut self) {
        let _ = self.stop_fixture();
    }
}

pub(super) fn text(r: &Value) -> Result<&str> {
    r["content"]
        .as_array()
        .and_then(|a| a.iter().find(|v| v["type"] == "text"))
        .and_then(|v| v["text"].as_str())
        .context("missing MCP text")
}
pub(super) fn success(r: &Value) -> Result<Value> {
    ensure!(r["isError"] == false, "tool refused: {}", text(r)?);
    Ok(serde_json::from_str(text(r)?)?)
}
pub(super) fn refusal(r: &Value, reason: &str) -> Result<String> {
    // A successful read may contain app data. Never put its text into a failed assertion.
    ensure!(
        r["isError"] == true,
        "expected {reason}, got a non-error MCP response"
    );
    let t = text(r)?;
    ensure!(t.contains(reason), "refusal did not contain {reason}");
    Ok(t.to_owned())
}
pub(super) fn observation(r: &Value) -> Result<Value> {
    if r["isError"] == true {
        let message = text(r)?.chars().take(200).collect::<String>();
        bail!("observation refused: {message}");
    }
    ensure!(
        r["isError"] == false && r.pointer("/structuredContent/ok") == Some(&Value::Bool(true)),
        "observe returned no successful structured data"
    );
    let mut d = r
        .pointer("/structuredContent/data")
        .filter(|v| v.is_object())
        .context("missing observation")?
        .clone();
    for e in d["elements"]
        .as_array_mut()
        .context("missing observed elements")?
    {
        for (name, source) in [
            ("id", "elementId"),
            ("parentId", "parent"),
            ("frame", "bounds"),
        ] {
            if let Some(v) = e.get(source) {
                e[name] = v.clone();
            } else {
                e.as_object_mut().context("invalid AX row")?.remove(name);
            }
        }
        if e["role"] == "AXStaticText" {
            if let Some(v) = e.get("value") {
                e["text"] = v.clone();
            } else {
                e.as_object_mut().unwrap().remove("text");
            }
        }
    }
    if !d["expiresInMs"].is_number()
        && let Some(sec) = d["expiresInSeconds"].as_f64()
    {
        d["expiresInMs"] = json!(sec * 1000.0);
    }
    Ok(d)
}
pub(super) fn elements(d: &Value) -> Result<&Vec<Value>> {
    d["elements"].as_array().context("missing AX elements")
}
pub(super) fn row<'a>(d: &'a Value, key: &str) -> Result<&'a Value> {
    elements(d)?
        .iter()
        .find(|e| e["identifier"] == key)
        .with_context(|| format!("missing fixture control {key}"))
}
pub(super) fn id<'a>(v: &'a Value, key: &str) -> Result<&'a str> {
    v[key]
        .as_str()
        .filter(|s| !s.is_empty())
        .with_context(|| format!("missing {key}"))
}
pub(super) fn observe_ref(d: &Value, e: &Value) -> Result<Value> {
    Ok(json!({"observation_id":id(d,"observationId")?,"element_id":id(e,"id")?}))
}

pub(super) fn span(v: &Value, op: &str) -> bool {
    v["event"] == "span_end" && v.pointer("/fields/operation").is_some_and(|s| s == op)
}

pub(super) fn run(
    root: &Path,
    suite: &str,
    task: &str,
    fixture: Fixture,
    scenario: impl FnOnce(&mut Lab) -> Result<Value>,
    trace_check: impl FnOnce(&[Value], &str, &mut Value) -> Result<()>,
) -> Result<()> {
    guest::require_vm(suite)?;
    let dir = guest::artifact_dir(root, suite)?;
    let result = (|| -> Result<Value> {
        let mut lab = Lab::launch(root, dir.clone(), suite, task, fixture)?;
        let report = scenario(&mut lab);
        let closed = lab.close();
        let mut report = match (report, closed) {
            (Err(e), Err(c)) => bail!("{e:#}; fixture cleanup also failed: {c:#}"),
            (Err(e), _) | (_, Err(e)) => return Err(e),
            (Ok(v), Ok(())) => v,
        };
        let raw = fs::read_to_string(dir.join("private/trace.jsonl"))?;
        let trace = raw
            .lines()
            .map(serde_json::from_str)
            .collect::<Result<Vec<Value>, _>>()?;
        report["traceEvents"] = json!(trace.len());
        report["fixture"] = lab.read()?;
        report["fixturePid"] = json!(lab.pid);
        report["outcome"] = json!("passed");
        trace_check(&trace, &raw, &mut report)?;
        Ok(report)
    })();
    match result {
        Ok(report) => {
            guest::publish(&dir, &report)?;
            println!("{suite} passed: {}", dir.display());
            Ok(())
        }
        Err(e) => {
            guest::publish(&dir, &json!({"outcome":"failed","error":format!("{e:#}")}))?;
            Err(e)
        }
    }
}
