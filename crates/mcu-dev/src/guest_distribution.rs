//! Run the focused package check inside the VM already owned by the session gate.
//! A changed package, verifier, incomplete transfer, failed check or missing receipt must fail.
use std::{
    collections::BTreeMap,
    env, fs,
    io::{self, Read, Write},
    path::{Component, Path, PathBuf},
    process::{Command, Output, Stdio},
    time::Instant,
};

use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};

use crate::provenance::sha256;

const VM: &str = "mcu-macos-27";
const APP: &str = "macOS Computer Use Worker.app";
const VERIFIER: &str = "dist/mcu-dev";
const STAGE: &str = "/tmp/mcu-distribution.";

fn bounded(seconds: &str, executable: &str) -> Command {
    let mut command = Command::new("/usr/bin/timeout");
    command.args(["-k", "5", seconds, executable]);
    command
}

fn guest(seconds: &str) -> Command {
    let mut command = bounded(seconds, "tart");
    command.args(["exec", VM]);
    command
}

fn leased_state() -> Result<PathBuf> {
    let state = env::home_dir()
        .context("missing home directory")?
        .join("Library/Caches/mcu-vm");
    let owner: Value = serde_json::from_slice(
        &fs::read(state.join("workflow.lock/owner.json"))
            .context("managed VM workflow lease required")?,
    )?;
    let token = env::var("MCU_VM_LEASE").context("managed VM workflow lease required")?;
    let pid = owner["pid"]
        .as_u64()
        .filter(|pid| (2..=i32::MAX as u64).contains(pid))
        .context("invalid VM lease owner")?;
    ensure!(
        !token.is_empty()
            && owner["token"].as_str() == Some(&token)
            && Command::new("/bin/kill")
                .args(["-0", &pid.to_string()])
                .status()?
                .success(),
        "current live VM workflow lease required"
    );
    Ok(state)
}
pub(super) fn leased_session(session: &Path) -> Result<()> {
    let state = leased_state()?;
    ensure!(
        fs::symlink_metadata(session)?.is_dir()
            && session.canonicalize()?.parent()
                == Some(state.join("sessions").canonicalize()?.as_path()),
        "expected a managed session directory"
    );
    Ok(())
}
fn managed_session(session: &Path) -> Result<()> {
    leased_session(session)?;
    ensure!(
        !session.join("native-distribution.json").try_exists()?
            && !session
                .join("native-distribution.guest.json")
                .try_exists()?,
        "native distribution evidence already exists"
    );
    Ok(())
}

// Drain both pipes to EOF while retaining at most 8 KiB from each in the host receipt.
fn diagnostic(mut pipe: impl Read) -> io::Result<String> {
    let mut bytes = Vec::new();
    pipe.by_ref().take(8192).read_to_end(&mut bytes)?;
    let omitted = io::copy(&mut pipe, &mut io::sink())?;
    let mut text = String::from_utf8_lossy(&bytes).into_owned();
    if omitted > 0 {
        text.push_str(&format!("\n[{omitted} additional bytes omitted]"));
    }
    Ok(text)
}

fn checked(command: &mut Command) -> Result<Output> {
    let output = command
        .output()
        .with_context(|| format!("starting {command:?}"))?;
    ensure!(
        output.status.success(),
        "{command:?}: {}: {}",
        output.status,
        String::from_utf8_lossy(&output.stderr).trim()
    );
    Ok(output)
}

fn store(path: &Path, bytes: &[u8]) -> Result<()> {
    let mut file =
        tempfile::NamedTempFile::new_in(path.parent().context("missing receipt directory")?)?;
    file.write_all(bytes)?;
    file.as_file().sync_all()?;
    file.persist_noclobber(path)?;
    Ok(())
}

fn inputs(root: &Path, session: &Path, report: &mut Value) -> Result<BTreeMap<String, String>> {
    let provenance: Value =
        serde_json::from_slice(&fs::read(session.join("build-provenance.json"))?)?;
    let support_bytes = fs::read(session.join("e2e-support-manifest.json"))?;
    let support: Value = serde_json::from_slice(&support_bytes)?;
    ensure!(
        support["runtime"] == "rust"
            && provenance["supportManifestSha256"] == sha256(&support_bytes),
        "support receipt mismatch"
    );
    let verifier = support["products"]
        .as_array()
        .context("support products")?
        .iter()
        .find(|p| p["path"] == VERIFIER && p["source"] == "guarded-rust-build:mcu-dev")
        .context("prebuilt native verifier missing from support receipt")?;
    let mut files = BTreeMap::new();
    for f in provenance["workerFiles"]
        .as_array()
        .context("missing preparation inventory")?
    {
        let name = f["path"].as_str().context("missing inventory path")?;
        let path = Path::new(name);
        if name != VERIFIER && !path.starts_with(Path::new("build").join(APP)) {
            continue;
        }
        ensure!(
            path.components().all(|p| matches!(p, Component::Normal(_))),
            "non-relative artifact: {name}"
        );
        let source = root.join(path);
        ensure!(
            fs::symlink_metadata(&source)?.is_file(),
            "expected regular input: {name}"
        );
        let digest = sha256(&fs::read(&source)?);
        ensure!(f["sha256"] == digest, "prepared input changed: {name}");
        let guest_name = if name == VERIFIER {
            "mcu-dev"
        } else {
            name.strip_prefix("build/")
                .context("unexpected bundle path")?
        };
        ensure!(
            files.insert(guest_name.to_owned(), digest).is_none(),
            "duplicate input: {name}"
        );
    }
    ensure!(
        verifier["sha256"]
            .as_str()
            .is_some_and(|h| files.get("mcu-dev").is_some_and(|v| v == h)),
        "prepared verifier mismatch"
    );
    let manifest = format!("{APP}/Contents/Resources/rust-build-manifest.json");
    ensure!(
        provenance["rustManifestSha256"]
            .as_str()
            .is_some_and(|h| files.get(&manifest).is_some_and(|v| v == h)),
        "prepared bundle manifest mismatch"
    );
    report["sourceDigest"] = provenance["sourceDigest"].clone();
    report["supportManifestSha256"] = provenance["supportManifestSha256"].clone();
    report["rustManifestSha256"] = provenance["rustManifestSha256"].clone();
    report["inputSha256"] = json!(files);
    Ok(files)
}

fn transfer(root: &Path, sources: &[PathBuf], destination: &str) -> Result<()> {
    let shell = root.join("scripts/tart-rsync.sh");
    let transport = format!(
        "/bin/sh '{}'",
        shell
            .to_str()
            .context("invalid rsync transport path")?
            .replace('\'', "'\\''")
    );
    checked(
        bounded("150", "/usr/bin/rsync")
            .args([
                "-a",
                "--checksum",
                "--timeout=120",
                "--rsync-path=/usr/bin/rsync",
                "-e",
                &transport,
            ])
            .args(sources)
            .arg(format!("{VM}:{destination}")),
    )?;
    Ok(())
}

/// Standalone VM commands need a matching driver even before a full checkout sync.
pub(super) fn stage_helper(root: &Path) -> Result<()> {
    leased_state()?;
    let bytes = checked(guest("15").args(["/bin/sh", "-c", r#"printf '%s' "$HOME""#]))?.stdout;
    let home = std::str::from_utf8(&bytes)?;
    let user = home
        .strip_prefix("/Users/")
        .context("unexpected guest home")?;
    ensure!(
        !matches!(user, "" | "." | "..")
            && user
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || b"._-".contains(&c)),
        "unexpected guest home"
    );
    let tools = format!("{home}/vm-tools");
    let target = format!("{tools}/mcu-dev");
    checked(guest("15").args(["/bin/mkdir", "-p", &tools]))?;
    let exe = env::current_exe()?;
    let digest = sha256(&fs::read(&exe)?);
    transfer(root, &[exe], &target)?;
    let checked_hash =
        checked(guest("30").args(["/usr/bin/openssl", "dgst", "-sha256", "-r", &target]))?.stdout;
    ensure!(
        std::str::from_utf8(&checked_hash)?
            .split_whitespace()
            .next()
            == Some(digest.as_str()),
        "staged guest helper driver digest mismatch"
    );
    println!("{target}");
    Ok(())
}

fn exercise(
    root: &Path,
    session: &Path,
    staged: &str,
    files: &BTreeMap<String, String>,
    report: &mut Value,
) -> Result<()> {
    transfer(
        root,
        &[root.join("build").join(APP), root.join(VERIFIER)],
        &format!("{staged}/"),
    )?;
    let mut hash = guest("30");
    hash.args(["/usr/bin/openssl", "dgst", "-sha256", "-r"]);
    let paths: Vec<_> = files
        .keys()
        .map(|name| format!("{staged}/{name}"))
        .collect();
    let started = Instant::now();
    let result = checked(hash.args(&paths));
    report["guestInputHashMs"] = json!(started.elapsed().as_millis());
    report["guestInputHashTool"] = json!("/usr/bin/openssl dgst -sha256 -r");
    let hashes = String::from_utf8(result?.stdout)?;
    let expected: Vec<_> = files
        .values()
        .zip(&paths)
        .map(|(h, p)| format!("{h} *{p}"))
        .collect();
    ensure!(
        hashes.lines().eq(expected.iter().map(String::as_str)),
        "guest input SHA-256 differs from prepared inputs"
    );
    report["guestInputsVerified"] = json!(true);
    let evidence = format!("{staged}/result.json");
    let mut child = guest("195")
        .arg("/usr/bin/env")
        .arg("MACOS_COMPUTER_USE_E2E_VM=1")
        .arg(format!("MACOS_COMPUTER_USE_APP_PATH={staged}/{APP}"))
        .arg(format!("{staged}/mcu-dev"))
        .args([
            "verify-native",
            "--source-checkout",
            staged,
            "--evidence",
            &evidence,
        ])
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .context("starting guest verify-native command")?;
    let stderr = child.stderr.take().context("missing guest stderr pipe")?;
    let reader = std::thread::spawn(move || diagnostic(stderr));
    let stdout = diagnostic(child.stdout.take().context("missing guest stdout pipe")?);
    let exit = child.wait()?;
    report["guestExit"] = json!(exit.code());
    report["guestStdout"] = json!(stdout?);
    report["guestStderr"] = json!(
        reader
            .join()
            .map_err(|_| anyhow::anyhow!("guest stderr reader panicked"))??
    );
    let present = guest("30")
        .args(["/bin/test", "-f", &evidence])
        .status()
        .with_context(|| format!("verify-native command {exit}; checking guest evidence"))?;
    ensure!(
        present.success(),
        "verify-native command {exit} produced no accessible receipt; guest stdout/stderr are in the host report (file check {present})"
    );
    let digest = String::from_utf8(
        checked(guest("30").args(["/usr/bin/openssl", "dgst", "-sha256", "-r", &evidence]))?.stdout,
    )?;
    let bytes = checked(guest("30").args(["/bin/cat", &evidence]))?.stdout;
    let received = sha256(&bytes);
    ensure!(
        digest.split_whitespace().next() == Some(received.as_str()),
        "guest receipt digest mismatch"
    );
    store(&session.join("native-distribution.guest.json"), &bytes)?;
    report["guestEvidence"] = json!({"path":"native-distribution.guest.json","sha256":received});
    let verdict: Value = serde_json::from_slice(&bytes)?;
    ensure!(
        verdict["suite"] == "native-distribution"
            && verdict["outcome"] == "passed"
            && exit.success(),
        "native distribution check exited {}: {}",
        exit,
        verdict["failure"]
    );
    Ok(())
}

pub fn run(root: &Path, session: &Path) -> Result<()> {
    managed_session(session)?;
    let started = Instant::now();
    let mut report =
        json!({"version":1,"suite":"native-distribution","vm":VM,"guestInputsVerified":false});
    let result = (|| -> Result<()> {
        let files = inputs(root, session, &mut report)?;
        let os = String::from_utf8(
            checked(guest("30").arg("/usr/bin/sw_vers").arg("-productVersion"))?.stdout,
        )?;
        report["guestOS"] = json!(os.trim());
        ensure!(
            os.trim().split('.').next() == Some("27"),
            "expected macOS 27"
        );
        let path = String::from_utf8(
            checked(guest("30").args(["/usr/bin/mktemp", "-d", "/tmp/mcu-distribution.XXXXXXXX"]))?
                .stdout,
        )?;
        let staged = path.trim();
        ensure!(
            staged
                .strip_prefix(STAGE)
                .is_some_and(|s| s.len() == 8 && s.bytes().all(|c| c.is_ascii_alphanumeric())),
            "unexpected private guest directory"
        );
        let result = exercise(root, session, staged, &files, &mut report);
        let cleanup = checked(guest("30").args(["/bin/rm", "-rf", staged]));
        report["guestCleanup"] = json!(cleanup.is_ok());
        if let Err(error) = &cleanup {
            report["guestCleanupError"] = json!(format!("{error:#}"));
        }
        result?;
        cleanup?;
        Ok(())
    })();
    report["outcome"] = json!(if result.is_ok() { "passed" } else { "failed" });
    report["failure"] = json!(result.as_ref().err().map(|e| format!("{e:#}")));
    report["wallMs"] = json!(started.elapsed().as_millis());
    store(
        &session.join("native-distribution.json"),
        &serde_json::to_vec_pretty(&report)?,
    )?;
    println!("{}", session.join("native-distribution.json").display());
    result
}
