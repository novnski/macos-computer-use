use anyhow::{Result, ensure};
use serde_json::Value;
use std::{
    env, fs,
    io::Write,
    path::{Path, PathBuf},
    process::Command,
    time::{SystemTime, UNIX_EPOCH},
};

pub(crate) fn require_vm(suite: &str) -> Result<()> {
    ensure!(
        env::var("MACOS_COMPUTER_USE_E2E_VM").as_deref() == Ok("1"),
        "{suite} requires the test VM"
    );
    let hv = Command::new("/usr/sbin/sysctl")
        .args(["-n", "kern.hv_vmm_present"])
        .output()?;
    ensure!(
        hv.status.success() && hv.stdout.trim_ascii() == b"1",
        "{suite} requires the test VM"
    );
    Ok(())
}

pub(crate) fn artifact_dir(root: &Path, suite: &str) -> Result<PathBuf> {
    let parent = root.join("artifacts");
    fs::create_dir_all(&parent)?;
    let ms = SystemTime::now().duration_since(UNIX_EPOCH)?.as_millis();
    Ok(tempfile::Builder::new()
        .prefix(&format!("{suite}-{ms}-"))
        .tempdir_in(parent)?
        .keep())
}

pub(crate) fn publish(directory: &Path, result: &Value) -> Result<PathBuf> {
    let mut file = tempfile::NamedTempFile::new_in(directory)?;
    serde_json::to_writer_pretty(file.as_file_mut(), result)?;
    file.write_all(b"\n")?;
    let path = directory.join("result.json");
    file.persist(&path)?;
    Ok(path)
}
