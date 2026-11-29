//! Drive the real VM coordinator against a disposable Git checkout with real TypeScript and
//! Swift compilation and controlled version probes. Nested VM operations are forbidden. The
//! coordinator and the package commands it starts still run under Bun. The fixture step and
//! every readback are native.
mod fixture;
mod readback;

use crate::guest;
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    env, fs,
    io::{Read, Seek},
    os::unix::{
        fs::{PermissionsExt, symlink},
        process::{CommandExt, ExitStatusExt},
    },
    path::{Path, PathBuf},
    process::{Command, Stdio},
    thread,
    time::{Duration, Instant},
};

const STEPS: [&str; 5] = [
    "check",
    "rust-check",
    "eval-check",
    "build",
    "catalog-check",
];
const APP: &str = "build/macOS Computer Use Worker.app";
const PRODUCT: &str = "dist/prepared-fixture-runtime";
const RECORDS: [&str; 3] = [
    "rust-build-manifest.json",
    "e2e-support-manifest.json",
    "build-provenance.json",
];
const TSCONFIG: &str = r#"{"compilerOptions":{"noEmit":true,"types":[]},"files":["probe.ts"]}"#;

struct Output {
    exit: i32,
    timed_out: bool,
    stdout: String,
    output: String,
}
struct Suite {
    project: PathBuf,
    root: PathBuf,
    sessions: PathBuf,
    bun: PathBuf,
    receipt: Vec<u8>,
    evidence: Vec<Value>,
    controls: BTreeMap<&'static str, u32>,
}

fn text(mut file: fs::File) -> Result<String> {
    file.rewind()?;
    let mut bytes = Vec::new();
    file.read_to_end(&mut bytes)?;
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}
fn read_json(path: &Path) -> Result<Value> {
    Ok(serde_json::from_slice(&fs::read(path)?)?)
}
fn macho(path: &Path) -> Result<bool> {
    let mut magic = [0; 4];
    fs::File::open(path)?.read_exact(&mut magic)?;
    Ok(matches!(
        u32::from_be_bytes(magic),
        0xcffa_edfe | 0xcafe_babe | 0xcafe_babf
    ))
}

impl Suite {
    fn pass(&mut self, control: &'static str) {
        *self.controls.entry(control).or_default() += 1;
    }
    fn sessions(&self) -> usize {
        fs::read_dir(&self.sessions).map_or(0, Iterator::count)
    }
    fn counters(&self) -> Result<String> {
        Ok(fs::read_to_string(self.root.join("checks.jsonl"))?)
    }
    /// Bound every child at the frozen suite's 120 seconds and stop its whole group on expiry.
    fn spawn(&self, command: &mut Command) -> Result<Output> {
        let (out, err) = (tempfile::tempfile()?, tempfile::tempfile()?);
        let mut path = vec![self.root.join("bin"), self.root.join("node_modules/.bin")];
        path.extend(env::split_paths(&env::var_os("PATH").unwrap_or_default()));
        let mut child = command
            .current_dir(&self.root)
            .env("PATH", env::join_paths(path)?)
            .env("MCU_WORKFLOW_TEST_ROOT", &self.root)
            .env("MCU_VM_LEASE", "")
            .stdin(Stdio::null())
            .stdout(out.try_clone()?)
            .stderr(err.try_clone()?)
            .process_group(0)
            .spawn()
            .with_context(|| format!("start {}", command.get_program().display()))?;
        let deadline = Instant::now() + Duration::from_secs(120);
        let mut timed_out = false;
        let status = loop {
            if let Some(status) = child.try_wait()? {
                break status;
            }
            if !timed_out && Instant::now() >= deadline {
                timed_out = true;
                unsafe { libc::kill(-(child.id() as i32), libc::SIGKILL) };
            }
            thread::sleep(Duration::from_millis(20));
        };
        let stdout = text(out)?;
        Ok(Output {
            exit: status
                .code()
                .unwrap_or_else(|| 128 + status.signal().unwrap_or(0)),
            timed_out,
            output: format!("{stdout}{}", text(err)?),
            stdout,
        })
    }
    fn cli(&mut self, args: &[&str], refusal: Option<&str>) -> Result<String> {
        let mut command = Command::new(&self.bun);
        command.arg(self.project.join("scripts/vm.ts")).args(args);
        let run = self.spawn(&mut command)?;
        self.evidence
            .push(json!({"args":args,"exit":run.exit,"output":run.output,"stdout":run.stdout}));
        ensure!(!run.timed_out, "vm {args:?} exceeded 120 seconds");
        ensure!(
            (run.exit == 0) == refusal.is_none(),
            "vm {args:?} exited {}: {}",
            run.exit,
            run.output
        );
        if let Some(reason) = refusal {
            ensure!(
                run.output.contains(reason),
                "vm {args:?} did not report {reason:?}: {}",
                run.output
            );
        }
        Ok(run.stdout)
    }
    /// A plan or a usage refusal must end before a session exists.
    fn sessionless(&mut self, args: &[&str], refusal: Option<&str>) -> Result<String> {
        let before = self.sessions();
        let stdout = self.cli(args, refusal)?;
        ensure!(self.sessions() == before, "vm {args:?} created a session");
        self.pass("session:none-created");
        Ok(stdout)
    }
    fn session(&mut self, args: &[&str], refusal: Option<&str>) -> Result<(PathBuf, Value)> {
        let before = self.sessions();
        let stdout = self.cli(args, refusal)?;
        let path = Path::new(stdout.trim_end().rsplit('\n').next().unwrap_or_default());
        let result =
            read_json(path).with_context(|| format!("vm {args:?} printed no session result"))?;
        ensure!(
            self.sessions() == before + 1,
            "vm {args:?} did not create exactly one session"
        );
        let directory = path.parent().context("session result has no directory")?;
        Ok((directory.to_owned(), result))
    }
    fn calls(&mut self) -> Result<()> {
        let (session, result) = self.session(&["prepare"], None)?;
        ensure!(
            result["action"] == "prepare"
                && result["outcome"] == "passed"
                && result["coverage"] == "not-applicable",
            "unexpected preparation result: {result}"
        );
        let steps = result["steps"]
            .as_array()
            .context("preparation has no steps")?;
        ensure!(
            steps.iter().map(|s| &s["name"]).eq(STEPS),
            "unexpected preparation steps: {steps:?}"
        );
        let receipt = result["preparation"]
            .as_str()
            .context("preparation printed no receipt")?
            .to_owned();
        let before = self.counters()?;
        ensure!(
            before == "check\nrust-check\nbuild\ncatalog-check\n",
            "package commands ran as {before:?}"
        );
        self.pass("counters:each-command-once-in-order");
        self.receipt = fs::read(&receipt)?;
        self.sealed(&session, &result, Path::new(&receipt))?;
        self.compilers()?;

        let reuse = ["prepare", "--prepared", &receipt];
        let path = Path::new(&receipt);
        self.reused(&reuse, &result, path)?;
        ensure!(self.counters()? == before, "reuse reran preparation");
        let selected = [
            "verify",
            "--prepared",
            &receipt,
            "--suite",
            "rust-saved-workflows",
            "--plan",
        ];
        let plan: Value = serde_json::from_str(&self.sessionless(&selected, None)?)?;
        ensure!(
            plan["preparedReceipt"] == receipt
                && plan["coverage"] == "selected"
                && plan["suites"]
                    .as_array()
                    .is_some_and(|s| s.iter().any(|n| n == "rust-saved-workflows")),
            "the plan lost the receipt or the selection: {plan}"
        );

        let untracked = self.root.join("untracked.ts");
        fs::write(&untracked, "export const changed = true;\n")?;
        self.refused(&reuse, "Source changed", path)?;
        fs::remove_file(&untracked)?;
        let input = self.root.join("node_modules/input.txt");
        fs::write(&input, "dependency-v2")?;
        self.refused(&reuse, "Dependencies changed", path)?;
        fs::write(&input, "dependency-v1")?;
        let product = self.root.join(PRODUCT);
        fs::write(&product, "changed-output")?;
        self.refused(&reuse, "Build outputs changed", path)?;
        fs::write(&product, "original-output")?;
        // Restore the observed mode. A restrictive umask creates the product 0600.
        let original = fs::metadata(&product)?.permissions();
        fs::set_permissions(&product, fs::Permissions::from_mode(0o755))?;
        self.refused(&reuse, "Build outputs changed", path)?;
        fs::set_permissions(&product, original)?;
        let alias = self.root.join("node_modules/alias");
        symlink("input.txt", &alias)?;
        self.refused(&reuse, "Dependencies changed", path)?;
        fs::remove_file(&alias)?;

        let original = read_json(path)?;
        let short: Vec<_> = original["checks"]
            .as_array()
            .context("receipt has no checks")?
            .iter()
            .filter(|check| check["name"] != "catalog-check")
            .collect();
        let edited = self.root.join("edited.receipt.json");
        let name = edited.to_string_lossy().into_owned();
        let edit = ["prepare", "--prepared", &name];
        for (field, value, reason) in [
            ("checkout", json!("/unrelated"), "another checkout"),
            ("version", json!(1), "invalid"),
            ("checks", json!(short), "invalid"),
            ("checks", json!([]), "invalid"),
            (
                "toolsDigest",
                json!("changed"),
                "Toolchain/configuration changed",
            ),
        ] {
            let mut copy = original.clone();
            copy[field] = value;
            fs::write(&edited, serde_json::to_vec(&copy)?)?;
            self.refused(&edit, reason, path)?;
        }
        self.sessionless(&["prepare", "--prepared"], Some("requires one"))?;
        let twice = [
            "verify",
            "--prepared",
            &receipt,
            "--prepared",
            &receipt,
            "--plan",
        ];
        self.sessionless(&twice, Some("requires one"))?;
        self.reused(&reuse, &result, path)?;
        ensure!(
            self.counters()? == before,
            "a refusal rebuilt or reran checks"
        );
        let accepted = self.evidence.iter().filter(|c| c["exit"] == 0).count();
        ensure!(
            self.evidence.len() == 16 && accepted == 4,
            "expected 16 coordinator calls with 4 accepted, saw {} with {accepted}",
            self.evidence.len()
        );
        Ok(())
    }
}

pub fn run(root: &Path) -> Result<()> {
    guest::require_vm("workflow-prepared")?;
    let artifact = root.join("artifacts/workflow-prepared");
    fs::create_dir_all(&artifact)?;
    let checkout = tempfile::Builder::new().prefix("mcu-prepared-").tempdir()?;
    let mut suite = Suite {
        project: root.to_owned(),
        root: checkout.path().canonicalize()?,
        sessions: env::home_dir()
            .context("missing home directory")?
            .join("Library/Caches/mcu-vm/sessions"),
        bun: PathBuf::new(),
        receipt: Vec::new(),
        evidence: Vec::new(),
        controls: BTreeMap::new(),
    };
    let result = suite.fixture().and_then(|()| suite.calls());
    let calls = suite.evidence.len();
    let accepted = suite.evidence.iter().filter(|c| c["exit"] == 0).count();
    let outcome = if result.is_ok() { "passed" } else { "failed" };
    let mut report = json!({
        "ok": result.is_ok(),
        "outcome": outcome,
        "calls": calls,
        "accepted": accepted,
        "refused": calls - accepted,
        "controls": suite.controls,
        "umask": format!("{:03o}", readback::umask()),
        "bun": {
            "executable": suite.bun,
            "runs": ["scripts/vm.ts", "package commands started by the coordinator"],
        },
        "evidence": suite.evidence,
    });
    if let Err(error) = &result {
        report["failure"] = json!(format!("{error:#}"));
    }
    guest::publish(&artifact, &report)?;
    println!(
        "{}",
        json!({"outcome":outcome,"calls":calls,"accepted":accepted,"artifact":artifact})
    );
    result.and(
        checkout
            .close()
            .context("removing the prepared-workflow checkout"),
    )
}
