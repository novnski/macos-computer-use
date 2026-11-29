//! Public `vm prepare` and `vm check`: the host checks, the build and the preparation receipt.
//! Neither action starts, stops or changes a guest. Every other action stays with the outer
//! coordinator, whose commands, evidence files and messages this module reproduces.
//!
//! A checkout whose package entries are the standard ones is prepared without Bun or Node: the
//! commands those entries stand for are started directly and the receipt is version 3. Any other
//! checkout keeps the package commands behind `bun run` and the version 2 receipt.
mod children;

use super::{build_process, preparation, preparation_inputs, provenance, vm_lease::Lease};
use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json, value::RawValue};
use std::{
    env, fs,
    path::{Path, PathBuf},
    process::Command,
    time::Instant,
};

struct Request {
    vm: String,
    receipt: Option<PathBuf>,
}
#[derive(Serialize)]
struct Step {
    name: &'static str,
    exit: i32,
    ms: u64,
    log: PathBuf,
}
struct Session<'a> {
    root: &'a Path,
    sessions: &'a Path,
    directory: &'a Path,
    digest: &'a Value,
    /// The coordinator's Bun version. `None` when no JavaScript runtime takes part.
    bun: Option<&'a str>,
    token: &'a str,
    steps: Vec<Step>,
}
/// What `preparation seal` and `preparation reuse` print.
#[derive(Deserialize)]
struct Reply {
    provenance: Box<RawValue>,
    path: String,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Timings {
    wall_ms: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    preparation_validation_ms: Option<u64>,
}
// Field order is the key order of the coordinator's result.json. Absent values are omitted.
#[derive(Serialize)]
struct Report<'a> {
    vm: &'a str,
    source: &'a Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    provenance: Option<Box<RawValue>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    preparation: Option<&'a str>,
    timings: Timings,
    coverage: &'static str,
    action: &'a str,
    suites: [&'a str; 0],
    outcome: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    failure: Option<&'a str>,
    steps: &'a [Step],
    inventory: &'a [children::Row],
}

/// The first argument names the VM unless it is an option. Option errors come before it.
fn request(version: &str, args: &[String]) -> Result<Request> {
    let (name, mut rest) = match args.split_first() {
        Some((first, rest)) if !first.starts_with("--") => (first.as_str(), rest.to_vec()),
        _ => (version, args.to_vec()),
    };
    let mut receipt = None;
    if let Some(index) = rest.iter().position(|arg| arg == "--prepared") {
        let path = rest
            .get(index + 1)
            .filter(|path| !path.is_empty() && !path.starts_with("--"));
        ensure!(
            path.is_some() && rest.iter().rposition(|arg| arg == "--prepared") == Some(index),
            "--prepared requires one preparation receipt path"
        );
        receipt = path.map(std::path::absolute).transpose()?;
        rest.drain(index..index + 2);
    }
    ensure!(
        rest.is_empty(),
        "Unknown preparation option: {}",
        rest.join(" ")
    );
    let short = name.strip_prefix("mcu-macos-").unwrap_or(name);
    ensure!(
        short == version,
        "Unmanaged VM {name}. Use one of {version}; duplicate/golden/feature VMs are forbidden."
    );
    Ok(Request {
        vm: format!("mcu-macos-{short}"),
        receipt,
    })
}

/// Indent compact JSON as the coordinator's result.json nests it, keeping the key order.
fn indented(compact: &str, mut depth: usize) -> String {
    let mut out = String::with_capacity(compact.len() * 2);
    let mut chars = compact.chars().peekable();
    let (mut string, mut escaped) = (false, false);
    let line = |out: &mut String, depth: usize| {
        out.push('\n');
        out.extend(std::iter::repeat_n("  ", depth));
    };
    while let Some(c) = chars.next() {
        if string {
            out.push(c);
            if escaped {
                escaped = false;
            } else if c == '\\' {
                escaped = true;
            } else if c == '"' {
                string = false;
            }
            continue;
        }
        match c {
            '"' => {
                string = true;
                out.push(c);
            }
            '{' | '[' => {
                out.push(c);
                // An empty object or array stays on one line.
                if let Some(close) = chars.next_if(|next| matches!(next, '}' | ']')) {
                    out.push(close);
                } else {
                    depth += 1;
                    line(&mut out, depth);
                }
            }
            '}' | ']' => {
                depth = depth.saturating_sub(1);
                line(&mut out, depth);
                out.push(c);
            }
            ',' => {
                out.push(c);
                line(&mut out, depth);
            }
            ':' => out.push_str(": "),
            c if c.is_ascii_whitespace() => {}
            c => out.push(c),
        }
    }
    out
}

type Commands = Vec<Vec<Vec<String>>>;

impl Session<'_> {
    /// One of the standard commands: a script of this checkout, or this driver.
    fn direct(&self, words: &[String]) -> Result<Command> {
        let script = words[0].strip_prefix("./");
        let mut command = match script {
            Some(script) => Command::new(self.root.join(script)),
            None => Command::new(env::current_exe()?),
        };
        command.args(&words[1..]);
        if script.is_none() {
            command.arg("--source-checkout").arg(self.root);
        }
        Ok(command)
    }

    /// Validate an earlier receipt, or run the five host steps and seal a new one.
    fn prepare(
        &mut self,
        receipt: Option<&Path>,
        standard: Option<Commands>,
    ) -> Result<(Reply, Option<u64>)> {
        if let Some(path) = receipt {
            let started = Instant::now();
            let reply: Reply =
                serde_json::from_slice(&self.receipt("reuse", json!({ "path": path }))?)?;
            let ms = started.elapsed().as_millis() as u64;
            println!("Reused host preparation ({ms} ms): {}", reply.path);
            return Ok((reply, Some(ms)));
        }
        let inputs: Value = serde_json::from_slice(&self.receipt("inputs", json!({}))?)?;
        const STEPS: [&str; 5] = [
            "check",
            "rust-check",
            "eval-check",
            "build",
            "catalog-check",
        ];
        if let Some(standard) = standard {
            // Standard package entries: start what they stand for, without Bun or a shell.
            for (name, lines) in STEPS.into_iter().zip(&standard) {
                let commands = lines.iter().map(|words| self.direct(words));
                let commands = commands.collect::<Result<_>>()?;
                self.step(name, commands)?;
            }
        } else {
            // Custom package commands belong to the workflow root, so they stay behind `bun run`.
            let package = |script: &str| {
                let mut command = Command::new("bun");
                command.args(["run", script]);
                vec![command]
            };
            self.step("check", package("check:source"))?;
            self.step("rust-check", package("check:rust"))?;
            let mut eval = Command::new(env::current_exe()?);
            eval.args(["check-eval", "--source-checkout"])
                .arg(self.root);
            self.step("eval-check", vec![eval])?;
            self.step("build", package("build"))?;
            self.step("catalog-check", package("check:catalog"))?;
        }
        let sealed = self.receipt("seal", json!({ "inputs": inputs, "steps": self.steps }))?;
        let reply: Reply = serde_json::from_slice(&sealed)?;
        println!(
            "Host checks/build prepared; VM verification pending: {}",
            reply.path
        );
        Ok((reply, None))
    }
}

/// Returns whether the session passed. A failed session has already printed its failure and its
/// result path, so the caller only has to exit non-zero.
pub(super) fn run(root: &Path, version: &str, action: &str, args: &[String]) -> Result<bool> {
    ensure!(
        matches!(action, "prepare" | "check"),
        "vm {action} belongs to the session coordinator"
    );
    let started = Instant::now();
    let request = request(version, args)?;
    // A signal must end the session through the code below, or the lease would be left behind.
    build_process::install_signals()?;
    let standard = match request.receipt {
        None => preparation_inputs::standard_commands(root)?,
        Some(_) => None,
    };
    let bun = match (&request.receipt, &standard) {
        // Standard commands are started directly: no JavaScript runtime is needed or reported.
        (None, Some(_)) => None,
        // Custom package commands run behind Bun, and the version 2 receipt binds its version.
        (None, None) => Some(children::coordinator_bun()?),
        // Only a version 2 receipt binds Bun's version, so only it starts Bun. Bun's absence is
        // not an error here: the receipt command refuses that receipt itself.
        (Some(receipt), _) if preparation::reuse_needs_bun(receipt) => {
            children::coordinator_bun().ok()
        }
        // Version 3, or a receipt the receipt command refuses: no JavaScript runtime is started.
        (Some(_), _) => None,
    };
    let sessions = env::home_dir()
        .context("missing home directory")?
        .join("Library/Caches/mcu-vm/sessions");
    let lease = Lease::acquire(&format!("{action} {} ", request.vm))?;
    mcu_artifacts::session_capacity(&sessions)?;
    children::owned_storage(root, &lease.token)?;
    let name = chrono::Utc::now().format("%Y-%m-%dT%H-%M-%S-%3fZ");
    let directory = sessions.join(name.to_string());
    fs::create_dir_all(&directory)?;
    let source = provenance::snapshot(root)?;
    fs::write(
        directory.join("source-snapshot.json"),
        serde_json::to_string_pretty(&source)?,
    )?;
    let mut session = Session {
        root,
        sessions: &sessions,
        directory: &directory,
        digest: &source["digest"],
        bun: bun.as_deref(),
        token: &lease.token,
        steps: Vec::new(),
    };
    let attempt = session.prepare(request.receipt.as_deref(), standard);
    let mut failure = attempt
        .as_ref()
        .err()
        .map(|error| format!("Error: {error:#}"));
    if let Some(text) = &failure {
        eprintln!("{text}");
    }
    let inventory = children::inventory()?;
    if provenance::snapshot(root)?["digest"] != source["digest"] {
        failure.get_or_insert_with(|| {
            "Source changed during session; coverage receipt invalid".to_owned()
        });
    }
    let running = |row: &children::Row| {
        row.get("Name") == Some(&json!(request.vm)) && row.get("State") == Some(&json!("running"))
    };
    if inventory.iter().any(running) {
        failure.get_or_insert_with(|| "Guest still running after stop".to_owned());
    }
    let (reply, validation) = attempt.ok().unzip();
    let provenance = reply
        .as_ref()
        .map(|reply| RawValue::from_string(indented(reply.provenance.get(), 1)))
        .transpose()?;
    let report = Report {
        vm: &request.vm,
        source: &source,
        provenance,
        preparation: reply.as_ref().map(|reply| reply.path.as_str()),
        timings: Timings {
            wall_ms: started.elapsed().as_millis() as u64,
            preparation_validation_ms: validation.flatten(),
        },
        coverage: "not-applicable",
        action,
        suites: [],
        outcome: if failure.is_some() {
            "failed"
        } else {
            "passed"
        },
        failure: failure.as_deref(),
        steps: &session.steps,
        inventory: &inventory,
    };
    let result = directory.join("result.json");
    fs::write(&result, serde_json::to_string_pretty(&report)?)?;
    session.receipt("last-result", json!({}))?;
    println!("{}", result.display());
    Ok(failure.is_none())
}
