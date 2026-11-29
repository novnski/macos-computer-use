//! Run the artifact half of vm-workflow against the staged CLI. All materialization
//! checks below read the guest filesystem independently of the artifact crate.
use crate::guest;
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::{
    env, fs,
    os::unix::{
        fs::{FileTypeExt, PermissionsExt, symlink},
        net::UnixListener,
    },
    path::{Path, PathBuf},
    process::Command,
};

enum Expected<'a> {
    Pass(&'a str),
    Refuse(&'a str),
    RefuseWith(&'a str, &'a str, &'a str),
}
use Expected::{Pass, Refuse, RefuseWith};

struct Checks {
    records: Vec<Value>,
    driver: PathBuf,
    capture: fn(&mut Command) -> Result<(i32, String)>,
}

impl Checks {
    fn cli(&mut self, action: &str, paths: &[&Path], expected: Expected<'_>) -> Result<()> {
        let mut cmd = Command::new(&self.driver);
        cmd.args(["artifacts", action])
            .args(paths)
            .env("MCU_VM_LEASE", "");
        let (success, text) = match expected {
            Pass(s) => (true, s),
            Refuse(s) => (false, s),
            RefuseWith(s, key, value) => {
                cmd.env(key, value);
                (false, s)
            }
        };
        let args: Vec<_> = std::iter::once(self.driver.as_os_str())
            .chain(cmd.get_args())
            .map(|s| s.to_string_lossy().into_owned())
            .collect();
        let (exit, output) = (self.capture)(&mut cmd)?;
        self.records
            .push(json!({"args":args, "exit":exit, "output":output}));
        ensure!(
            (exit == 0) == success && output.contains(text),
            "artifacts {action}: expected {text:?}, got exit {exit}: {output}"
        );
        Ok(())
    }
}
fn read_json(path: &Path) -> Result<Value> {
    Ok(serde_json::from_slice(&fs::read(path)?)?)
}
fn mode(path: &Path, bits: u32) -> Result<()> {
    Ok(fs::set_permissions(path, fs::Permissions::from_mode(bits))?)
}
fn check_artifacts(lab: &Path, checks: &mut Checks) -> Result<()> {
    let source = lab.join("source");
    let out = lab.join("out");
    let run1 = out.join("run1");
    let run2 = out.join("run2");
    let pending = source.join(".vm-export-pending");
    let program = Path::new("Protocol Fixture.app/Contents/MacOS/fixture");
    let image = [137, 80, 78, 71];
    fs::create_dir_all(
        source
            .join(program)
            .parent()
            .context("missing fixture directory")?,
    )?;
    fs::create_dir_all(&out)?;
    fs::write(source.join(program), "repeatable fixture bytes")?;
    mode(&source.join(program), 0o755)?;
    fs::write(source.join("result.json"), b"{\"outcome\":\"passed\"}\n")?;
    fs::write(source.join("screen.png"), image)?;
    symlink("result.json", source.join("latest"))?;

    for run in [&run1, &run2] {
        fs::write(&pending, "retain until export succeeds")?;
        checks.cli("export", &[&source, run], Pass("artifact export complete"))?;
        ensure!(pending.try_exists()?, "export removed the pending marker");
        let manifest = run.join("artifacts.json");
        if run == &run1 {
            checks.cli(
                "acknowledge",
                &[&source, &manifest],
                Refuse("unverified artifact snapshot"),
            )?;
        }
        checks.cli("verify", &[run], Pass("artifact snapshot verified"))?;
        checks.cli(
            "acknowledge",
            &[&source, &manifest],
            Pass("artifact acknowledgement complete"),
        )?;
        ensure!(
            !pending.try_exists()?,
            "acknowledgement kept the pending marker"
        );
    }
    let manifest_path = run1.join("artifacts.json");
    let manifest = read_json(&manifest_path)?;
    let second = read_json(&run2.join("artifacts.json"))?;
    ensure!(
        second["addedBytes"] == 0 && manifest["entries"] == second["entries"],
        "repeat export changed the snapshot"
    );
    for entry in fs::read_dir(&run1)? {
        ensure!(
            !entry?.file_name().to_string_lossy().ends_with(".app"),
            "loose app in exported run"
        );
    }
    let restored = lab.join("restored");
    checks.cli(
        "restore",
        &[&manifest_path, &restored],
        Pass("artifact restore complete"),
    )?;
    ensure!(
        fs::read(restored.join(program))? == b"repeatable fixture bytes"
            && fs::read(restored.join("screen.png"))? == image,
        "restored payload differs"
    );
    ensure!(
        fs::metadata(restored.join(program))?.permissions().mode() & 0o777 == 0o755,
        "restored executable mode differs"
    );
    ensure!(
        fs::read_link(restored.join("latest"))? == Path::new("result.json"),
        "restored link differs"
    );

    fs::write(&pending, "quota must preserve this")?;
    check_ipc_and_links(lab, &source, &out, checks)?;
    check_quotas(lab, &out, &run1, checks)?;
    check_damaged_evidence(lab, &source, &out, &run1, checks)
}

fn check_ipc_and_links(lab: &Path, source: &Path, out: &Path, checks: &mut Checks) -> Result<()> {
    let fifo = "telemetry-negative-case.fifo";
    let status = Command::new("/usr/bin/mkfifo")
        .args(["-m", "600"])
        .arg(source.join(fifo))
        .status()?;
    ensure!(status.success(), "mkfifo failed: {status}");
    drop(UnixListener::bind(source.join("closed.sock"))?);
    let ipc = out.join("fifo-run");
    checks.cli("export", &[source, &ipc], Pass("artifact export complete"))?;
    checks.cli("verify", &[&ipc], Pass("artifact snapshot verified"))?;
    let ipc_manifest = ipc.join("artifacts.json");
    let typed = read_json(&ipc_manifest)?;
    ensure!(
        typed["version"] == 2
            && entries(&typed)?
                .iter()
                .any(|e| e["path"] == fifo && e["kind"] == "fifo"),
        "FIFO missing from v2 manifest"
    );
    let dest = lab.join("fifo-restored");
    checks.cli(
        "restore",
        &[&ipc_manifest, &dest],
        Pass("artifact restore complete"),
    )?;
    let node = fs::metadata(dest.join(fifo))?;
    ensure!(
        node.file_type().is_fifo()
            && node.permissions().mode() & 0o777 == 0o600
            && fs::metadata(dest.join("closed.sock"))?
                .file_type()
                .is_socket(),
        "restored IPC node type or permissions differ"
    );

    let target = "/not-a-real-external-fixture-target";
    symlink(target, source.join("external-link"))?;
    let external = out.join("link-metadata-run");
    checks.cli(
        "export",
        &[source, &external],
        Pass("artifact export complete"),
    )?;
    checks.cli("verify", &[&external], Pass("artifact snapshot verified"))?;
    let path = external.join("artifacts.json");
    ensure!(
        entries(&read_json(&path)?)?
            .iter()
            .any(|e| e["path"] == "external-link" && e["target"] == target),
        "archived link target differs"
    );
    let dest = lab.join("external-link-restore");
    checks.cli("restore", &[&path, &dest], Refuse("unsafe artifact link"))?;
    ensure!(
        fs::symlink_metadata(&dest).is_err_and(|e| e.kind() == std::io::ErrorKind::NotFound),
        "refused restore created its destination"
    );

    Ok(())
}

fn check_quotas(lab: &Path, out: &Path, run1: &Path, checks: &mut Checks) -> Result<()> {
    checks.cli("preflight", &[out], Pass("artifact capacity available"))?;
    checks.cli(
        "verify",
        &[run1],
        RefuseWith(
            "artifact budget exceeded: run",
            "MCU_ARTIFACT_RUN_MAX_BYTES",
            "1",
        ),
    )?;
    let sessions = lab.join("sessions");
    fs::create_dir_all(sessions.join("session"))?;
    fs::write(
        sessions.join("session/build.log"),
        "retained build evidence",
    )?;
    checks.cli(
        "session-preflight",
        &[&sessions],
        Pass("artifact capacity available"),
    )?;
    checks.cli(
        "session-preflight",
        &[&sessions],
        RefuseWith(
            "session metadata budget exceeded",
            "MCU_ARTIFACT_SESSION_MAX_BYTES",
            "1",
        ),
    )?;
    for (key, reason) in [
        (
            "MCU_ARTIFACT_RUN_METADATA_MAX_BYTES",
            "run metadata budget exceeded",
        ),
        (
            "MCU_ARTIFACT_METADATA_MAX_BYTES",
            "metadata budget exceeded",
        ),
    ] {
        checks.cli("preflight", &[out], RefuseWith(reason, key, "1"))?;
    }
    Ok(())
}

fn check_damaged_evidence(
    lab: &Path,
    source: &Path,
    out: &Path,
    run1: &Path,
    checks: &mut Checks,
) -> Result<()> {
    let manifest_path = run1.join("artifacts.json");
    let original = fs::read(&manifest_path)?;
    let manifest: Value = serde_json::from_slice(&original)?;
    let pending = source.join(".vm-export-pending");
    let loose = run1.join("Unexpected.app");
    fs::create_dir(&loose)?;
    checks.cli(
        "verify",
        &[run1],
        Refuse("loose app bundle in artifact output"),
    )?;
    ensure!(
        pending.try_exists()?,
        "refused verification removed pending evidence"
    );
    fs::remove_dir(loose)?;
    let mut edited = manifest.clone();
    edited["addedBytes"] = json!(123);
    fs::write(&manifest_path, serde_json::to_vec(&edited)?)?;
    checks.cli(
        "acknowledge",
        &[source, &manifest_path],
        Refuse("artifact verification receipt mismatch"),
    )?;
    ensure!(
        pending.try_exists()?,
        "substituted manifest cleared pending evidence"
    );
    fs::write(&manifest_path, &original)?;
    checks.cli(
        "export",
        &[source, &out.join("quota")],
        RefuseWith(
            "artifact budget exceeded",
            "MCU_ARTIFACT_STORE_MAX_BYTES",
            "1",
        ),
    )?;
    ensure!(
        pending.try_exists()?,
        "quota refusal cleared pending evidence"
    );
    let file = entries(&manifest)?
        .iter()
        .find(|e| e["kind"] == "file")
        .context("missing regular file in manifest")?;
    let digest = file["sha256"].as_str().context("missing object digest")?;
    ensure!(
        digest.len() == 64 && digest.bytes().all(|c| c.is_ascii_hexdigit()),
        "invalid object digest"
    );
    let object = out
        .join("_artifact-objects")
        .join(&digest[..2])
        .join(format!("{digest}.blob"));
    let bytes = fs::read(&object)?;
    mode(&object, 0o644)?;
    fs::write(&object, b"corrupt")?;
    checks.cli(
        "export",
        &[source, &out.join("corrupt")],
        Refuse("corrupt artifact object"),
    )?;
    checks.cli("verify", &[run1], Refuse("corrupt artifact object"))?;
    checks.cli(
        "acknowledge",
        &[source, &manifest_path],
        Refuse("corrupt artifact object"),
    )?;
    ensure!(pending.try_exists()?, "corrupt evidence was acknowledged");
    fs::write(object, bytes)?;

    let bad = run1.join("unsafe.json");
    for (entry, dest, reason) in [
        (
            json!({"kind":"file","path":"../escape","sha256":digest,"size":file["size"],"mode":0o644}),
            "unsafe",
            "unsafe artifact path",
        ),
        (
            json!({"kind":"link","path":"escape","target":"../../outside","mode":0o777,"mtime":0}),
            "unsafe-link",
            "unsafe artifact link",
        ),
    ] {
        let mut edited = manifest.clone();
        edited["entries"] = json!([entry]);
        fs::write(&bad, serde_json::to_vec(&edited)?)?;
        checks.cli("restore", &[&bad, &lab.join(dest)], Refuse(reason))?;
    }
    checks.cli(
        "restore",
        &[&manifest_path, &lab.join("host")],
        RefuseWith("guest-only", "MACOS_COMPUTER_USE_E2E_VM", ""),
    )?;
    Ok(())
}
fn entries(value: &Value) -> Result<&Vec<Value>> {
    value["entries"]
        .as_array()
        .context("manifest entries missing")
}
pub fn run(root: &Path, capture: fn(&mut Command) -> Result<(i32, String)>) -> Result<()> {
    guest::require_vm("vm-workflow artifacts")?;
    let directory = root.join("artifacts/vm-workflow");
    fs::create_dir_all(&directory)?;
    let lab = tempfile::Builder::new()
        .prefix("export-")
        .tempdir_in(&directory)?
        .keep();
    let mut checks = Checks {
        records: Vec::new(),
        driver: env::current_exe()?,
        capture,
    };
    let result = check_artifacts(&lab, &mut checks);
    let outcome = if result.is_ok() { "passed" } else { "failed" };
    let mut report =
        json!({"outcome":outcome,"checks":checks.records.len(),"results":checks.records});
    if let Err(e) = &result {
        report["error"] = json!(format!("{e:#}"));
    }
    guest::publish(&lab, &report)?;
    println!("{report}");
    result
}
