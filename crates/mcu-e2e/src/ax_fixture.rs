//! Guest-only Accessibility probe sessions and MCP readback.
pub(super) use crate::ax_app::Fixture;
use crate::{
    ax_app::{App, checked},
    ax_preferences::Preferences,
    guest,
    mcp::Mcp,
};
use anyhow::{Context, Result, bail, ensure};
use regex::Regex;
use serde_json::{Value, json};
use std::{
    fs,
    os::unix::fs::DirBuilderExt,
    path::{Path, PathBuf},
    process::Command,
    time::Duration,
};
pub(super) fn front() -> Result<(String, u32)> {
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
pub(super) fn verify_focus(before: &(String, u32)) -> Result<()> {
    let after = front()?;
    if after.1 != before.1 {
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

pub(super) struct Lab {
    pub dir: PathBuf,
    pub app: App,
    companion: Option<App>,
    peer: Option<Mcp>,
    front: (String, u32),
    preferences: Option<Preferences>,
}
impl Lab {
    fn launch(
        root: &Path,
        dir: PathBuf,
        suite: &str,
        task: &str,
        fixture: Fixture,
    ) -> Result<Self> {
        let private = dir.join("private");
        fs::DirBuilder::new().mode(0o700).create(&private)?;
        let app = App::stage(root, &dir, fixture)?;
        let companion = match fixture {
            Fixture::DistractionTarget => Some(App::stage(root, &dir, Fixture::ForeignPopup)?),
            Fixture::Lookalike => Some(App::stage(root, &dir, Fixture::AppleLookalike)?),
            _ => None,
        };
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
            let prefs = Preferences::blocked_app(&private, app.bundle)?;
            cmd.env("MACOS_COMPUTER_USE_MIGRATION_SETTINGS_DOMAIN", &prefs.name);
            Some(prefs)
        } else {
            None
        };
        let mut lab = Self {
            dir,
            app,
            companion,
            front: front()?,
            peer: None,
            preferences,
        };
        lab.mark("launching_fixture", suite)?;
        lab.app.open()?;
        if let Some(other) = &mut lab.companion {
            other.open()?;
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
    pub fn companion(&self) -> Result<&App> {
        self.companion
            .as_ref()
            .context("suite requires a second fixture")
    }
    pub fn focus_kept(&self) -> Result<()> {
        verify_focus(&self.front)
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
            json!({"app":self.app.bundle,"limit":limit,"max_depth":depth}),
        )
    }
    pub fn observe(&mut self, limit: u32, depth: u32) -> Result<Value> {
        observation(&self.observe_raw(limit, depth)?)
    }
    pub fn close(&mut self) -> Result<()> {
        let closed = self.peer.take().map(|mut p| p.close()).transpose();
        let primary = self.app.stop();
        let secondary = self.companion.as_mut().map(App::stop).transpose();
        primary?;
        secondary?;
        closed?;
        ensure!(
            fs::metadata(self.dir.join("private/server.stderr"))?.len() == 0,
            "server stderr was not quiet"
        );
        Ok(())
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
    run_with(root, suite, task, fixture, scenario, |lab, report| {
        let raw = fs::read_to_string(lab.dir.join("private/trace.jsonl"))?;
        let trace = raw
            .lines()
            .map(serde_json::from_str)
            .collect::<Result<Vec<Value>, _>>()?;
        report["traceEvents"] = json!(trace.len());
        report["fixture"] = lab.app.read()?;
        report["fixturePid"] = json!(lab.app.pid);
        trace_check(&trace, &raw, report)
    })
}

pub(super) fn run_with(
    root: &Path,
    suite: &str,
    task: &str,
    fixture: Fixture,
    scenario: impl FnOnce(&mut Lab) -> Result<Value>,
    finish: impl FnOnce(&Lab, &mut Value) -> Result<()>,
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
        report["outcome"] = json!("passed");
        finish(&lab, &mut report)?;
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
