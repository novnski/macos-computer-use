use mcu_engine::{EngineSnapshot, LocalEngine};
use mcu_protocol::TraceContext;
use std::{
    sync::mpsc::{self, Receiver, SyncSender},
    time::Duration,
};

#[derive(Clone)]
pub struct Status {
    pub native: EngineSnapshot,
    pub stored_screen_grant: Option<bool>,
}
type Reply = Result<Status, String>;

/// Keep native snapshots and the screen-access probe off the UI thread.
pub struct StatusWorker {
    sender: SyncSender<mpsc::Sender<Reply>>,
}
impl StatusWorker {
    pub fn new(engine: LocalEngine) -> Self {
        let (sender, receiver) = mpsc::sync_channel::<mpsc::Sender<Reply>>(1);
        let _ = std::thread::Builder::new()
            .name("mcu-ui-status".into())
            .spawn(move || {
                while let Ok(reply) = receiver.recv() {
                    let result = (|| {
                        let native = engine
                            .snapshot(TraceContext::root())
                            .map_err(|_| "Native status is unavailable".to_owned())?;
                        let stored_screen_grant = if native.permissions.screen_recording {
                            Some(true)
                        } else {
                            probe_screen_access().ok()
                        };
                        if let Some(granted) = stored_screen_grant {
                            engine.operator_note_screen_access_probe(granted);
                        }
                        Ok(Status {
                            native,
                            stored_screen_grant,
                        })
                    })();
                    let _ = reply.send(result);
                }
            });
        Self { sender }
    }
    pub fn request(&self) -> Result<Receiver<Reply>, String> {
        let (sender, receiver) = mpsc::channel();
        self.sender
            .try_send(sender)
            .map_err(|_| "A status check is already running".to_owned())?;
        Ok(receiver)
    }
}
#[link(name = "CoreGraphics", kind = "framework")]
unsafe extern "C" {
    fn CGPreflightScreenCaptureAccess() -> bool;
}
pub fn screen_access_granted() -> bool {
    !mcu_engine::simulated_missing_grants() && unsafe { CGPreflightScreenCaptureAccess() }
}
/// A fresh same-bundle process observes grants made after this owner started. It never captures.
pub fn probe_screen_access() -> Result<bool, String> {
    use std::{
        io::Read,
        process::{Command, Stdio},
        time::Instant,
    };
    let binary = std::env::current_exe().map_err(|e| e.to_string())?;
    let mut child = Command::new(binary)
        .arg("--screen-access-probe")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| e.to_string())?;
    let start = Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                if !status.success() {
                    return Err("Fresh-process grant check failed".into());
                }
                break;
            }
            Ok(None) => {}
            Err(e) => return Err(e.to_string()),
        }
        if start.elapsed() > Duration::from_secs(2) {
            let _ = child.kill();
            let _ = child.wait();
            return Err("Fresh-process grant check timed out".into());
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    let mut value = String::new();
    child
        .stdout
        .take()
        .ok_or("Grant probe had no output")?
        .take(65)
        .read_to_string(&mut value)
        .map_err(|e| e.to_string())?;
    match value.trim() {
        "granted" => Ok(true),
        "denied" => Ok(false),
        _ => Err("Grant probe returned an invalid result".into()),
    }
}
