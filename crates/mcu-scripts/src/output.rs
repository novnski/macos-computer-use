use serde_json::{Value, json};
use std::{
    fs,
    io::Write,
    os::unix::fs::OpenOptionsExt,
    path::Path,
    sync::atomic::{AtomicBool, AtomicUsize, Ordering},
    time::Instant,
};
pub struct Shared {
    pub directory: std::path::PathBuf,
    pub target: String,
    pub started: Instant,
    pub replied: AtomicBool,
    pub reply_finished: AtomicBool,
    pub delivered: AtomicUsize,
    pub refused: AtomicUsize,
}
pub fn atomic(directory: &Path, name: &str, bytes: &[u8]) -> std::io::Result<()> {
    let temporary = directory.join(format!(".{name}-{}.tmp", std::process::id()));
    let mut file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW)
        .open(&temporary)?;
    file.write_all(bytes)?;
    file.sync_all()?;
    fs::rename(temporary, directory.join(name))
}
#[link(name = "ApplicationServices", kind = "framework")]
unsafe extern "C" {
    fn AXIsProcessTrusted() -> bool;
}
#[link(name = "CoreGraphics", kind = "framework")]
unsafe extern "C" {
    fn CGPreflightScreenCaptureAccess() -> bool;
}
pub fn grants() -> (bool, bool) {
    unsafe { (AXIsProcessTrusted(), CGPreflightScreenCaptureAccess()) }
}
impl Shared {
    pub fn reply(&self, mut value: Value) {
        if self
            .replied
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .is_err()
        {
            while !self.reply_finished.load(Ordering::Acquire) {
                std::thread::yield_now();
            }
            return;
        }
        value["grants"] = json!({"accessibility":unsafe{AXIsProcessTrusted()},"screenRecording":unsafe{CGPreflightScreenCaptureAccess()}});
        value["runnerBundleId"] = json!("dev.novnski.macos-computer-use.scripts");
        value["runnerPath"] = json!(std::env::current_exe().ok().and_then(|p| {
            p.ancestors()
                .find(|p| p.extension().is_some_and(|ext| ext == "app"))
                .map(Path::to_path_buf)
        }));
        if value.get("automation").is_none() {
            value["automation"] = json!({"status":"unknown","prompted":false,"target":self.target});
        }
        if value.get("events").is_none() {
            value["events"] = json!({"delivered":self.delivered.load(Ordering::Acquire),"refused":self.refused.load(Ordering::Acquire),"addressTypes":[]});
        }
        value["elapsedMs"] = json!(self.started.elapsed().as_millis());
        if let Ok(bytes) = serde_json::to_vec(&value) {
            let _ = atomic(&self.directory, "response.json", &bytes);
        }
        self.reply_finished.store(true, Ordering::Release);
    }
}
