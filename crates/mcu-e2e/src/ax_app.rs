//! Build, launch and retire one independently observable macOS fixture application.
use anyhow::{Context, Result, bail, ensure};
use serde_json::Value;
use std::{
    fs, io,
    os::unix::ffi::OsStrExt,
    path::{Path, PathBuf},
    process::Command,
    thread,
    time::{Duration, Instant},
};

pub(super) const BATCH: &str = "dev.novnski.macos-computer-use.fixture.batch";
const BUDGET: &str = "dev.novnski.macos-computer-use.fixture.rust-read-budget";
pub(super) fn checked(c: &mut Command) -> Result<String> {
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
    OperatorState,
    ReadBudget,
    NativeActions,
    ProtectedTarget,
    Finance,
    DistractionTarget,
    ForeignPopup,
    Lookalike,
    AppleLookalike,
    WebOverlay,
}

pub(super) struct App {
    pub bundle: &'static str,
    pub pid: i32,
    state: PathBuf,
    app: PathBuf,
    binary: PathBuf,
    fixture: Fixture,
    stopped: bool,
}
impl App {
    pub fn stage(root: &Path, dir: &Path, fixture: Fixture) -> Result<Self> {
        let (name, exe, source, bundle) = match fixture {
            Fixture::DistractionTarget => (
                "Rust Distraction Target",
                "rust-distraction-target",
                "e2e/RustBlockersFixture.swift",
                "dev.novnski.macos-computer-use.fixture.rust-distraction-target",
            ),
            Fixture::ForeignPopup => (
                "Rust Foreign Popup",
                "rust-foreign-popup",
                "e2e/RustForeignModalFixture.swift",
                "dev.novnski.macos-computer-use.fixture.rust-distraction-foreign",
            ),
            Fixture::Lookalike => (
                "Rust Lookalike Fixture",
                "rust-lookalike-fixture",
                "e2e/RustBlockersFixture.swift",
                "dev.novnski.macos-computer-use.fixture.rust-lookalike",
            ),
            Fixture::AppleLookalike => (
                "Apple Lookalike Control",
                "apple-lookalike-control",
                "e2e/RustBlockersFixture.swift",
                "com.apple.macos-computer-use.lookalike-control",
            ),
            Fixture::WebOverlay => (
                "Rust Web Overlay Fixture",
                "rust-web-overlay-fixture",
                "e2e/RustWebOverlayFixture.swift",
                "dev.novnski.macos-computer-use.fixture.rust-web-overlay",
            ),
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
            Fixture::Batch | Fixture::OperatorState => (
                "Batch Fixture",
                "batch-fixture",
                "e2e/BatchFixture.swift",
                if fixture == Fixture::Batch {
                    BATCH
                } else {
                    "dev.novnski.macos-computer-use.fixture.operator-state"
                },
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

        let state = dir.join("private").join(match fixture {
            Fixture::DistractionTarget => "target.json",
            Fixture::ForeignPopup => "foreign.json",
            Fixture::Lookalike => "app.json",
            Fixture::AppleLookalike => "apple.json",
            _ => "fixture.json",
        });
        Ok(Self {
            bundle,
            pid: 0,
            state,
            app,
            binary: binary.canonicalize()?,
            fixture,
            stopped: true,
        })
    }
    pub fn open(&mut self) -> Result<()> {
        self.stopped = false;
        let mut launch = Command::new("/usr/bin/open");
        launch
            .args(["-g", "-n"])
            .arg(&self.app)
            .arg("--args")
            .arg(&self.state);
        if self.fixture == Fixture::NativeActions {
            launch.arg("main");
        }
        checked(&mut launch)?;
        let s = self.wait(
            15_000,
            |s| s["pid"].as_i64().is_some_and(|p| p > 1),
            "fixture launch",
        )?;
        let pid = i32::try_from(s["pid"].as_i64().unwrap())?;
        ensure!(
            matches_pid(pid, &self.binary),
            "fixture PID does not own the launched binary"
        );
        self.pid = pid;
        if self.fixture == Fixture::NativeActions {
            self.command("focus prefilled")?;
            self.wait(
                5000,
                |s| s["focus"] == "prefilled",
                "prefilled text field focus",
            )?;
        }
        Ok(())
    }
    pub fn read(&self) -> Result<Value> {
        Ok(serde_json::from_slice(&fs::read(&self.state)?)?)
    }
    pub fn read_if_present(&self) -> Result<Option<Value>> {
        match self.read() {
            Err(e)
                if e.downcast_ref::<io::Error>()
                    .is_some_and(|e| e.kind() == io::ErrorKind::NotFound) =>
            {
                Ok(None)
            }
            result => result.map(Some),
        }
    }
    pub fn wait(&self, ms: u64, pred: impl Fn(&Value) -> bool, label: &str) -> Result<Value> {
        let end = Instant::now() + Duration::from_millis(ms);
        loop {
            if let Some(v) = self.read_if_present()?
                && pred(&v)
            {
                return Ok(v);
            }
            ensure!(Instant::now() < end, "timed out waiting for {label}");
            thread::sleep(Duration::from_millis(25));
        }
    }
    pub fn command(&self, value: &str) -> Result<()> {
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
    pub fn stop(&mut self) -> Result<()> {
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
}
impl Drop for App {
    fn drop(&mut self) {
        let _ = self.stop();
    }
}
