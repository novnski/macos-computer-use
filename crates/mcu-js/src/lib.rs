//! Persistent, bounded JavaScript cells with no Node/Bun process or runtime download.
//! The isolate lives on one dedicated thread; cancellation never detaches executing work.
use std::{
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicU64, Ordering},
        mpsc,
    },
    time::{Duration, Instant},
};

use mcu_protocol::TraceContext;
use serde_json::Value as JsonValue;
use tokio::sync::oneshot;
use tokio_util::sync::CancellationToken;

mod effects;
mod isolate;
mod isolate_setup;
pub use effects::JsEffect;
mod media;
mod module_loader;
mod output;
mod publication;
mod utilities;
mod utility_fs;
use isolate::Isolate;
pub use media::{image_dimensions, png_pixel};
pub use output::{IMAGE_BYTES_LIMIT, JsImage, JsOutput, png_dimensions};

pub const TEXT_LIMIT: usize = 24 * 1024;
pub const CODE_LIMIT: usize = 256 * 1024;

static NEXT_CELL_ID: AtomicU64 = AtomicU64::new(1);

/// Every binding must honor this control while blocked and must never replay a call.
#[derive(Clone)]
pub struct JsCallContext {
    pub trace: TraceContext,
    pub generation: u64,
    /// Unique per cell, unlike the generation, which many cells share.
    pub cell_id: u64,
    pub deadline: Instant,
    pub cancellation: CancellationToken,
    pub lifetime: CancellationToken,
    pub reset_cancellation: CancellationToken,
    current_generation: Arc<AtomicU64>,
    reset_token: Arc<Mutex<CancellationToken>>,
    effects: Arc<effects::CellEffects>,
    app_content: Arc<AtomicBool>,
}

impl JsCallContext {
    /// Label only this executing cell when a binding reads or returns application data.
    pub fn mark_app_content(&self) {
        self.app_content.store(true, Ordering::Relaxed);
    }
    pub fn begin_effect(&self, operation: &'static str) -> Result<usize, JsError> {
        self.check()?;
        self.effects.begin(operation)
    }

    pub fn finish_effect(&self, index: usize, delivery: &'static str) {
        self.effects.finish(index, delivery);
    }
    fn invalidate(&self) -> (u64, bool) {
        let mut token = self.reset_token.lock().expect("generation token");
        let advanced = self
            .current_generation
            .compare_exchange(
                self.generation,
                self.generation + 1,
                Ordering::SeqCst,
                Ordering::SeqCst,
            )
            .is_ok();
        if advanced {
            token.cancel();
            *token = CancellationToken::new();
        }
        (self.current_generation.load(Ordering::SeqCst), advanced)
    }

    pub fn check(&self) -> Result<(), JsError> {
        if self.current_generation.load(Ordering::SeqCst) != self.generation {
            Err(JsError::new(
                "generation_invalidated",
                "JavaScript runtime was reset; queued work was discarded",
            ))
        } else if self.cancellation.is_cancelled() || self.lifetime.is_cancelled() {
            Err(JsError::new("cancelled", "JavaScript cell was cancelled"))
        } else if Instant::now() >= self.deadline {
            Err(JsError::new("timeout", "JavaScript cell timed out"))
        } else {
            Ok(())
        }
    }
}

/// A binding adapter runs on the isolate thread. It receives the exact method and JSON args.
/// Async transports can use a captured Tokio handle, passing the deadline/cancellation through.
pub trait JsBridge: Send + Sync + 'static {
    /// Retire external handles without blocking the JS/MCP executor.
    fn reset(&self, _generation: u64) {}
    fn call(
        &self,
        method: &str,
        args: JsonValue,
        control: &JsCallContext,
    ) -> Result<JsonValue, JsError>;

    /// Binary capture bypasses the bounded JSON value channel; it still belongs to the cell.
    fn capture(&self, _args: JsonValue, control: &JsCallContext) -> Result<JsImage, JsError> {
        control.check()?;
        Err(JsError::new(
            "unsupported_api",
            "native capture is unavailable in this bridge",
        ))
    }

    /// Called only after a retained native image was added to this cell's output.
    fn image_delivered(&self, _handle: &str, control: &JsCallContext) -> Result<(), JsError> {
        control.check()
    }

    /// Stage browser upload bytes in the owning session's private Rust-managed files.
    fn stage_upload(
        &self,
        _args: JsonValue,
        _bytes: Vec<u8>,
        control: &JsCallContext,
    ) -> Result<JsonValue, JsError> {
        control.check()?;
        Err(JsError::new(
            "unsupported_api",
            "browser upload staging is unavailable in this bridge",
        ))
    }
}

#[derive(Default)]
pub struct UnsupportedBridge;
impl JsBridge for UnsupportedBridge {
    fn call(
        &self,
        _method: &str,
        _args: JsonValue,
        control: &JsCallContext,
    ) -> Result<JsonValue, JsError> {
        control.check()?;
        Err(JsError::new(
            "unsupported_api",
            "native/browser bindings are not implemented in this migration checkpoint",
        ))
    }
}

#[derive(Clone, Debug)]
pub struct JsError {
    pub code: &'static str,
    pub message: String,
    pub details: Option<JsonValue>,
}
impl JsError {
    pub fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
            details: None,
        }
    }

    pub fn with_details(mut self, details: JsonValue) -> Self {
        self.details = Some(details);
        self
    }
}

#[derive(Debug)]
pub struct JsResult {
    pub output: Vec<JsOutput>,
    pub error: Option<JsError>,
    pub generation: u64,
    pub effects: Vec<JsEffect>,
    pub read_app_content: bool,
    pub guide_bytes: usize,
    pub protected_output_indices: Vec<usize>,
    /// Private per-cell candidates; output indices refer to `output`, never public metadata.
    pub explicit_observations: Vec<ExplicitObservation>,
    /// Cancels when this cell's JavaScript generation is reset or invalidated.
    pub publication_reset: Option<CancellationToken>,
    pub cell_id: u64,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ExplicitObservation {
    pub observation_id: String,
    pub app_pid: i32,
    pub exposure: ObservationExposure,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ObservationExposure {
    ScriptAccepted,
    OutputItem(usize),
    OutputPair(usize, usize),
    /// Emitted, but output shaping removed its witness. Still a candidate, so the server
    /// revokes it instead of letting it become script-held authority.
    Dropped,
}

enum Submission {
    Queued(oneshot::Receiver<JsResult>),
    Done(Box<JsResult>),
}
impl Submission {
    async fn into_future(self, fail: impl FnOnce(JsError) -> JsResult) -> JsResult {
        match self {
            Self::Queued(response) => response.await.unwrap_or_else(|_| {
                fail(JsError::new(
                    "runtime_failure",
                    "JavaScript isolate stopped",
                ))
            }),
            Self::Done(result) => *result,
        }
    }
}

struct Job {
    code: String,
    control: JsCallContext,
    reply: oneshot::Sender<JsResult>,
}
enum Command {
    Execute(Box<Job>),
    Fence(oneshot::Sender<()>),
}
struct SessionInner {
    active: Arc<Mutex<Option<JsCallContext>>>,
    sender: Option<mpsc::SyncSender<Command>>,
    thread: Option<std::thread::JoinHandle<()>>,
    generation: Arc<AtomicU64>,
    reset_token: Arc<Mutex<CancellationToken>>,
    publication_gate: Arc<tokio::sync::Mutex<()>>,
    lifetime: CancellationToken,
    bridge: Arc<dyn JsBridge>,
}
impl Drop for SessionInner {
    fn drop(&mut self) {
        self.lifetime.cancel();
        self.bridge.reset(u64::MAX);
        // Close an idle receiver, then wait for cancellation and isolate destruction. Dropping
        // a JoinHandle would otherwise detach work beyond this session's lifetime.
        self.sender.take();
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

#[derive(Clone)]
pub struct JsSession {
    inner: Arc<SessionInner>,
}
impl Default for JsSession {
    fn default() -> Self {
        Self::new(Arc::new(UnsupportedBridge), CancellationToken::new())
    }
}
impl JsSession {
    pub fn new(bridge: Arc<dyn JsBridge>, lifetime: CancellationToken) -> Self {
        let (sender, receiver) = mpsc::sync_channel::<Command>(32);
        let generation = Arc::new(AtomicU64::new(1));
        let reset_token = Arc::new(Mutex::new(CancellationToken::new()));
        let publication_gate = Arc::new(tokio::sync::Mutex::new(()));
        let lifecycle_bridge = bridge.clone();
        let active = Arc::new(Mutex::new(None::<JsCallContext>));
        let thread_active = active.clone();
        let thread = std::thread::Builder::new()
            .name("mcu-js".into())
            .spawn(move || {
                let mut engine: Option<(u64, Isolate)> = None;
                while let Ok(command) = receiver.recv() {
                    let job = match command {
                        Command::Execute(job) => job,
                        Command::Fence(reply) => {
                            // Ack follows destruction, not just the last cell's reply. Session
                            // cleanup cancels lifetime/reset first, so later submissions cannot act.
                            engine = None;
                            *thread_active.lock().expect("active JavaScript cell") = None;
                            let _ = reply.send(());
                            continue;
                        }
                    };
                    let generation = job.control.generation;
                    if let Err(error) = job.control.check() {
                        let _ = job.reply.send(JsResult {
                            output: vec![],
                            error: Some(error),
                            generation,
                            effects: vec![],
                            read_app_content: job.control.app_content.load(Ordering::Relaxed),
                            guide_bytes: 0,
                            protected_output_indices: vec![],
                            explicit_observations: vec![],
                            publication_reset: None,
                            cell_id: job.control.cell_id,
                        });
                        continue;
                    }
                    *thread_active.lock().expect("active JavaScript cell") =
                        Some(job.control.clone());
                    if engine
                        .as_ref()
                        .is_none_or(|(active, _)| *active != generation)
                    {
                        engine = None;
                        match Isolate::new(bridge.clone()) {
                            Ok(isolate) => engine = Some((generation, isolate)),
                            Err(error) => {
                                *thread_active.lock().expect("active JavaScript cell") = None;
                                let _ = job.reply.send(JsResult {
                                    output: vec![],
                                    error: Some(error),
                                    generation,
                                    effects: vec![],
                                    read_app_content: job
                                        .control
                                        .app_content
                                        .load(Ordering::Relaxed),
                                    guide_bytes: 0,
                                    protected_output_indices: vec![],
                                    explicit_observations: vec![],
                                    publication_reset: None,
                                    cell_id: job.control.cell_id,
                                });
                                continue;
                            }
                        }
                    }
                    let result = engine
                        .as_mut()
                        .expect("isolate initialized")
                        .1
                        .run(&job.code, job.control.clone());
                    if result.error.as_ref().is_some_and(|error| {
                        matches!(
                            error.code,
                            "timeout"
                                | "cancelled"
                                | "generation_invalidated"
                                | "runtime_failure"
                                | "background_work_refused"
                        )
                    }) {
                        // Only the generation that failed may advance the epoch. A concurrent reset wins.
                        let (current, advanced) = job.control.invalidate();
                        if advanced {
                            bridge.reset(current);
                        }
                        engine = None;
                    }
                    *thread_active.lock().expect("active JavaScript cell") = None;
                    let _ = job.reply.send(result);
                }
            })
            .expect("JavaScript isolate thread could not start");
        Self {
            inner: Arc::new(SessionInner {
                active,
                sender: Some(sender),
                thread: Some(thread),
                generation,
                reset_token,
                publication_gate,
                lifetime,
                bridge: lifecycle_bridge,
            }),
        }
    }

    /// Invalidates running and queued work immediately; the next cell creates a fresh isolate.
    pub fn reset(&self) -> u64 {
        let mut token = self.inner.reset_token.lock().expect("generation token");
        let generation = self.inner.generation.fetch_add(1, Ordering::SeqCst) + 1;
        token.cancel();
        *token = CancellationToken::new();
        self.inner.bridge.reset(generation);
        generation
    }

    /// Wait for preceding jobs and isolate destruction. Cleanup must cancel the session's
    /// lifetime and reset first; the fence also works while MCP handlers retain session clones.
    pub async fn wait_for_idle(&self, timeout: Duration) -> Result<(), JsError> {
        let deadline = tokio::time::Instant::now() + timeout;
        let (reply, response) = oneshot::channel();
        let mut command = Command::Fence(reply);
        loop {
            match self
                .inner
                .sender
                .as_ref()
                .expect("live session sender")
                .try_send(command)
            {
                Ok(()) => break,
                Err(mpsc::TrySendError::Disconnected(_)) => {
                    return Err(JsError::new(
                        "runtime_failure",
                        "JavaScript isolate stopped before its cleanup fence",
                    ));
                }
                Err(mpsc::TrySendError::Full(returned)) => command = returned,
            }
            if tokio::time::Instant::now() >= deadline {
                return Err(JsError::new(
                    "timeout",
                    "JavaScript cleanup queue did not settle before its deadline",
                ));
            }
            tokio::time::sleep_until(
                (tokio::time::Instant::now() + Duration::from_millis(1)).min(deadline),
            )
            .await;
        }
        tokio::time::timeout_at(deadline, response)
            .await
            .map_err(|_| {
                JsError::new(
                    "timeout",
                    "JavaScript cleanup did not settle before its deadline",
                )
            })?
            .map_err(|_| {
                JsError::new(
                    "runtime_failure",
                    "JavaScript isolate stopped before acknowledging cleanup",
                )
            })
    }

    pub async fn execute(
        &self,
        code: String,
        timeout: Duration,
        cancellation: CancellationToken,
    ) -> JsResult {
        self.execute_traced(code, timeout, cancellation, TraceContext::root())
            .await
    }

    pub async fn execute_traced(
        &self,
        code: String,
        timeout: Duration,
        cancellation: CancellationToken,
        trace: TraceContext,
    ) -> JsResult {
        self.submit_traced(code, timeout, cancellation, trace).await
    }

    /// Queues the cell synchronously, before this returns, and gives back its reply. A caller
    /// that orders cells passes its turn on as soon as this returns, not when the cell ends.
    pub fn submit_traced(
        &self,
        code: String,
        timeout: Duration,
        cancellation: CancellationToken,
        trace: TraceContext,
    ) -> impl std::future::Future<Output = JsResult> + Send + 'static {
        // MCP cancellation resolves at the client before native cleanup finishes. Enrol a
        // newly submitted cell in the successor epoch, never in the cancelled active epoch.
        // A cancelled queued cell is not the active cell and cannot reset its predecessor.
        let active = self
            .inner
            .active
            .lock()
            .expect("active JavaScript cell")
            .clone();
        if let Some(active) = active
            && (active.cancellation.is_cancelled() || Instant::now() >= active.deadline)
        {
            let (generation, advanced) = active.invalidate();
            if advanced {
                self.inner.bridge.reset(generation);
            }
        }
        let (generation, reset_cancellation) = {
            let token = self.inner.reset_token.lock().expect("generation token");
            (self.inner.generation.load(Ordering::SeqCst), token.clone())
        };
        let cell_id = NEXT_CELL_ID.fetch_add(1, Ordering::Relaxed);
        let fail = move |error| JsResult {
            cell_id,
            output: vec![],
            error: Some(error),
            generation,
            effects: vec![],
            read_app_content: false,
            guide_bytes: 0,
            protected_output_indices: vec![],
            explicit_observations: vec![],
            publication_reset: None,
        };
        if code.len() > CODE_LIMIT {
            let refused = fail(JsError::new(
                "invalid_input",
                "JavaScript code exceeds 256 KiB",
            ));
            return Submission::Done(Box::new(refused)).into_future(fail);
        }
        let (reply, response) = oneshot::channel();
        let control = JsCallContext {
            trace,
            generation,
            cell_id,
            deadline: Instant::now()
                + timeout.clamp(Duration::from_millis(1), Duration::from_secs(300)),
            cancellation,
            lifetime: self.inner.lifetime.clone(),
            current_generation: self.inner.generation.clone(),
            reset_cancellation,
            reset_token: self.inner.reset_token.clone(),
            effects: Arc::new(effects::CellEffects::default()),
            app_content: Arc::new(AtomicBool::new(false)),
        };
        if let Err(error) = control.check() {
            return Submission::Done(Box::new(fail(error))).into_future(fail);
        }
        match self
            .inner
            .sender
            .as_ref()
            .expect("live session sender")
            .try_send(Command::Execute(Box::new(Job {
                code,
                control,
                reply,
            }))) {
            Ok(()) => Submission::Queued(response),
            Err(mpsc::TrySendError::Full(_)) => Submission::Done(Box::new(fail(JsError::new(
                "queue_full",
                "JavaScript session already has 32 queued cells",
            )))),
            Err(mpsc::TrySendError::Disconnected(_)) => Submission::Done(Box::new(fail(
                JsError::new("runtime_failure", "JavaScript isolate stopped"),
            ))),
        }
        .into_future(fail)
    }
}
