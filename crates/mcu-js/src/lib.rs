//! Persistent, bounded JavaScript cells with no Node/Bun process or runtime download.
//! The isolate lives on one dedicated thread; cancellation never detaches executing work.
use std::{
    sync::{
        Arc, Mutex,
        atomic::{AtomicU64, Ordering},
        mpsc,
    },
    time::{Duration, Instant},
};

use serde_json::Value as JsonValue;
use tokio::sync::oneshot;
use tokio_util::sync::CancellationToken;

mod isolate;
use isolate::Isolate;

pub const TEXT_LIMIT: usize = 24 * 1024;
pub const CODE_LIMIT: usize = 256 * 1024;

/// Every binding must honor this control while blocked and must never replay a call.
#[derive(Clone)]
pub struct JsCallContext {
    pub generation: u64,
    pub deadline: Instant,
    pub cancellation: CancellationToken,
    pub lifetime: CancellationToken,
    pub reset_cancellation: CancellationToken,
    current_generation: Arc<AtomicU64>,
    reset_token: Arc<Mutex<CancellationToken>>,
}

impl JsCallContext {
    fn invalidate(&self) -> u64 {
        let mut token = self.reset_token.lock().expect("generation token");
        if self
            .current_generation
            .compare_exchange(
                self.generation,
                self.generation + 1,
                Ordering::SeqCst,
                Ordering::SeqCst,
            )
            .is_ok()
        {
            token.cancel();
            *token = CancellationToken::new();
        }
        self.current_generation.load(Ordering::SeqCst)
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
    fn call(
        &self,
        method: &str,
        args: JsonValue,
        control: &JsCallContext,
    ) -> Result<JsonValue, JsError>;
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
}
impl JsError {
    pub fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }
}

#[derive(Debug)]
pub struct JsResult {
    pub output: Vec<String>,
    pub error: Option<JsError>,
    pub generation: u64,
}

struct Job {
    code: String,
    control: JsCallContext,
    reply: oneshot::Sender<JsResult>,
}
struct SessionInner {
    sender: Option<mpsc::SyncSender<Job>>,
    thread: Option<std::thread::JoinHandle<()>>,
    generation: Arc<AtomicU64>,
    reset_token: Arc<Mutex<CancellationToken>>,
    lifetime: CancellationToken,
}
impl Drop for SessionInner {
    fn drop(&mut self) {
        self.lifetime.cancel();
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
        let (sender, receiver) = mpsc::sync_channel::<Job>(32);
        let generation = Arc::new(AtomicU64::new(1));
        let reset_token = Arc::new(Mutex::new(CancellationToken::new()));
        let thread = std::thread::Builder::new()
            .name("mcu-js".into())
            .spawn(move || {
                let mut engine: Option<(u64, Isolate)> = None;
                while let Ok(job) = receiver.recv() {
                    let generation = job.control.generation;
                    if let Err(error) = job.control.check() {
                        let _ = job.reply.send(JsResult {
                            output: vec![],
                            error: Some(error),
                            generation,
                        });
                        continue;
                    }
                    if engine
                        .as_ref()
                        .is_none_or(|(active, _)| *active != generation)
                    {
                        engine = None;
                        match Isolate::new(bridge.clone()) {
                            Ok(isolate) => engine = Some((generation, isolate)),
                            Err(error) => {
                                let _ = job.reply.send(JsResult {
                                    output: vec![],
                                    error: Some(error),
                                    generation,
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
                        job.control.invalidate();
                        engine = None;
                    }
                    let _ = job.reply.send(result);
                }
            })
            .expect("JavaScript isolate thread could not start");
        Self {
            inner: Arc::new(SessionInner {
                sender: Some(sender),
                thread: Some(thread),
                generation,
                reset_token,
                lifetime,
            }),
        }
    }

    /// Invalidates running and queued work immediately; the next cell creates a fresh isolate.
    pub fn reset(&self) -> u64 {
        let mut token = self.inner.reset_token.lock().expect("generation token");
        let generation = self.inner.generation.fetch_add(1, Ordering::SeqCst) + 1;
        token.cancel();
        *token = CancellationToken::new();
        generation
    }

    pub async fn execute(
        &self,
        code: String,
        timeout: Duration,
        cancellation: CancellationToken,
    ) -> JsResult {
        let (generation, reset_cancellation) = {
            let token = self.inner.reset_token.lock().expect("generation token");
            (self.inner.generation.load(Ordering::SeqCst), token.clone())
        };
        let fail = |error| JsResult {
            output: vec![],
            error: Some(error),
            generation,
        };
        if code.len() > CODE_LIMIT {
            return fail(JsError::new(
                "invalid_input",
                "JavaScript code exceeds 256 KiB",
            ));
        }
        let (reply, response) = oneshot::channel();
        let control = JsCallContext {
            generation,
            deadline: Instant::now()
                + timeout.clamp(Duration::from_millis(1), Duration::from_secs(300)),
            cancellation,
            lifetime: self.inner.lifetime.clone(),
            current_generation: self.inner.generation.clone(),
            reset_cancellation,
            reset_token: self.inner.reset_token.clone(),
        };
        if let Err(error) = control.check() {
            return fail(error);
        }
        match self
            .inner
            .sender
            .as_ref()
            .expect("live session sender")
            .try_send(Job {
                code,
                control,
                reply,
            }) {
            Ok(()) => response.await.unwrap_or_else(|_| {
                fail(JsError::new(
                    "runtime_failure",
                    "JavaScript isolate stopped",
                ))
            }),
            Err(mpsc::TrySendError::Full(_)) => fail(JsError::new(
                "queue_full",
                "JavaScript session already has 32 queued cells",
            )),
            Err(mpsc::TrySendError::Disconnected(_)) => fail(JsError::new(
                "runtime_failure",
                "JavaScript isolate stopped",
            )),
        }
    }
}
