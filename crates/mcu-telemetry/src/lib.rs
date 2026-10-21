//! Local-only, metadata-only structured telemetry.
//!
//! Producers enqueue events without touching disk. The bounded queue prefers dropping diagnostics
//! over delaying or replaying computer input. String values are restricted to safe labels so typed
//! text, accessibility values, clipboard data, URLs and other user content cannot accidentally be
//! logged through this API.

use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
    sync::{
        Arc,
        atomic::{AtomicU64, AtomicUsize, Ordering},
        mpsc::{self, Receiver, SyncSender, TrySendError},
    },
    thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use mcu_protocol::{Outcome, TraceContext, is_safe_label_byte};
use serde::Serialize;
use thiserror::Error;

mod correlation;
mod diagnostics;
mod storage;
mod terminal;
use storage::{acquire_owner, open_log, prepare_parent, writer_loop};

pub use correlation::{TRACE_META_KEY, trace_from_metadata, trace_metadata};
pub use diagnostics::{DiagnosticFile, DiagnosticManifest, diagnostic_manifest};

const DEFAULT_QUEUE_CAPACITY: usize = 4096;
const DEFAULT_MAX_FILE_BYTES: u64 = 8 * 1024 * 1024;
const DEFAULT_RETAINED_FILES: usize = 8;
pub const SCHEMA_VERSION: u8 = 2;
const MAX_QUEUE_CAPACITY: usize = 65_536;
const MAX_FIELDS: usize = 32;
const PRODUCERS_CLOSED: usize = 1 << (usize::BITS - 1);

#[derive(Debug, Error)]
pub enum TelemetryError {
    #[error("telemetry component is not a safe label")]
    InvalidComponent,
    #[error("telemetry path has no parent directory")]
    MissingParent,
    #[error("telemetry file is already owned by a live writer")]
    AlreadyOwned,
    #[error("telemetry setup failed: {0}")]
    Io(#[from] std::io::Error),
}

#[derive(Clone, Copy, Debug, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Level {
    Debug,
    Info,
    Warn,
    Error,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(transparent)]
pub struct SafeLabel(String);

impl SafeLabel {
    pub fn is_valid(value: &str) -> bool {
        !value.is_empty() && value.len() <= 128 && value.bytes().all(is_safe_label_byte)
    }

    pub fn new(value: impl Into<String>) -> Option<Self> {
        let value = value.into();
        Self::is_valid(&value).then_some(Self(value))
    }

    pub fn from_static(value: &'static str) -> Self {
        Self::new(value).expect("static telemetry label must be safe")
    }

    fn from_optional(value: &Option<String>) -> Option<Self> {
        value
            .as_deref()
            .filter(|value| Self::is_valid(value))
            .map(|value| Self(value.to_owned()))
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(untagged)]
enum FieldValue {
    Bool(bool),
    Count(u64),
    Signed(i64),
    Measurement(f64),
    Label(SafeLabel),
}

#[derive(Clone, Debug)]
pub struct TelemetryConfig {
    pub component: SafeLabel,
    pub file: Option<PathBuf>,
    pub stderr: bool,
    pub queue_capacity: usize,
    pub max_file_bytes: u64,
    pub retained_files: usize,
}

impl TelemetryConfig {
    pub fn new(component: &'static str) -> Result<Self, TelemetryError> {
        let component = SafeLabel::new(component).ok_or(TelemetryError::InvalidComponent)?;
        Ok(Self {
            component,
            file: std::env::var_os("MACOS_COMPUTER_USE_TRACE_FILE").map(PathBuf::from),
            stderr: std::env::var("MACOS_COMPUTER_USE_LOG_STDERR").as_deref() != Ok("0"),
            queue_capacity: DEFAULT_QUEUE_CAPACITY,
            max_file_bytes: DEFAULT_MAX_FILE_BYTES,
            retained_files: DEFAULT_RETAINED_FILES,
        })
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct Event {
    schema_version: u8,
    unix_micros: u128,
    monotonic_micros: u128,
    level: Level,
    component: SafeLabel,
    event: &'static str,
    pid: u32,
    process_instance_id: String,
    build_version: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    trace_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    span_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    parent_span_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    run_id: Option<SafeLabel>,
    #[serde(skip_serializing_if = "Option::is_none")]
    suite: Option<SafeLabel>,
    #[serde(skip_serializing_if = "Option::is_none")]
    task_id: Option<SafeLabel>,
    #[serde(skip_serializing_if = "Option::is_none")]
    episode_id: Option<SafeLabel>,
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    fields: BTreeMap<&'static str, FieldValue>,
    #[serde(skip_serializing_if = "is_zero")]
    dropped_before: u64,
    dropped_total: u64,
}

fn is_zero(value: &u64) -> bool {
    *value == 0
}

enum WriterMessage {
    Event(Box<Event>),
    Flush(mpsc::Sender<bool>),
    Shutdown(mpsc::Sender<bool>),
}

#[derive(Default)]
struct Counters {
    dropped_pending: AtomicU64,
    dropped_total: AtomicU64,
    written: AtomicU64,
    writer_errors: AtomicU64,
    queued: AtomicUsize,
    queue_high_water: AtomicUsize,
}

#[derive(Clone, Copy, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TelemetryStats {
    pub dropped_events: u64,
    pub pending_drops: u64,
    pub written_events: u64,
    pub writer_errors: u64,
    pub queue_capacity: usize,
    pub queue_high_water: usize,
}

struct Inner {
    sender: SyncSender<WriterMessage>,
    producers: AtomicUsize,
    counters: Arc<Counters>,
    queue_capacity: usize,
    component: SafeLabel,
    started: Instant,
    process_instance_id: String,
    terminal: terminal::TerminalWriter,
    file: Option<PathBuf>,
    process_trace: TraceContext,
}

#[derive(Clone)]
pub struct Telemetry {
    inner: Arc<Inner>,
}

impl Telemetry {
    pub fn start(config: TelemetryConfig) -> Result<Self, TelemetryError> {
        let mut config = config;
        config.queue_capacity = config.queue_capacity.clamp(1, MAX_QUEUE_CAPACITY);
        config.retained_files = config.retained_files.min(32);
        config.max_file_bytes = config.max_file_bytes.clamp(4096, 128 * 1024 * 1024);
        if let Some(path) = &config.file {
            prepare_parent(path)?;
        }
        let owner = if let Some(path) = config.file.as_ref() {
            match acquire_owner(path) {
                Ok(owner) => Some(owner),
                Err(TelemetryError::AlreadyOwned) => {
                    let mut alternate = path.as_os_str().to_owned();
                    alternate.push(format!(
                        ".{}.{}.jsonl",
                        config.component.0,
                        std::process::id()
                    ));
                    let alternate = PathBuf::from(alternate);
                    let owner = acquire_owner(&alternate)?;
                    config.file = Some(alternate);
                    Some(owner)
                }
                Err(error) => return Err(error),
            }
        } else {
            None
        };
        // Open and validate before reporting startup success, including FIFO/symlink refusal.
        let file = config.file.as_deref().map(open_log).transpose()?;
        let process_trace = TraceContext::root().with_benchmark_env();
        let process_instance_id = process_trace.trace_id.0.to_string();
        let counters = Arc::new(Counters::default());
        let terminal = terminal::TerminalWriter::new(
            &config,
            process_instance_id.clone(),
            process_trace.clone(),
            counters.clone(),
            owner,
        )?;
        let (sender, receiver) = mpsc::sync_channel(config.queue_capacity);
        let inner = Arc::new(Inner {
            sender,
            producers: AtomicUsize::new(0),
            counters: counters.clone(),
            queue_capacity: config.queue_capacity,
            component: config.component.clone(),
            started: Instant::now(),
            process_instance_id,
            terminal,
            file: config.file.clone(),
            process_trace,
        });
        let telemetry = Self { inner };
        let fault = telemetry.base_event(Level::Error, "writer_error", None);
        let writer_lease = telemetry.inner.terminal.clone();
        thread::Builder::new()
            .name(format!("mcu-telemetry-{}", std::process::id()))
            .spawn(move || {
                writer_loop(receiver, config, file, counters, fault);
                // Receiver and buffered file drain before the ownership descriptors are released,
                // even when the last producer disappears without installing a process guard.
                drop(writer_lease);
            })?;
        Ok(telemetry)
    }

    pub fn install_panic_hook(&self) {
        self.inner.terminal.install_panic_hook();
    }

    pub fn record_terminal(&self, reason: &'static str, trace: Option<&TraceContext>) {
        self.inner.terminal.record(reason, trace);
    }

    /// Keep this guard in main: every Rust return path is recorded, including early errors.
    pub fn process_guard(&self) -> ProcessGuard {
        self.install_panic_hook();
        self.event(Level::Info, "process_start", None).emit();
        ProcessGuard {
            telemetry: self.clone(),
            clean: false,
        }
    }

    pub fn stats(&self) -> TelemetryStats {
        stats(&self.inner.counters, self.inner.queue_capacity)
    }

    pub fn file_path(&self) -> Option<&Path> {
        self.inner.file.as_deref()
    }

    pub fn event(
        &self,
        level: Level,
        event: &'static str,
        trace: Option<&TraceContext>,
    ) -> EventBuilder<'_> {
        EventBuilder {
            telemetry: self,
            event: self.base_event(level, event, trace),
        }
    }

    pub fn span(&self, operation: SafeLabel, trace: TraceContext) -> Span {
        self.event(Level::Debug, "span_start", Some(&trace))
            .label("operation", operation.clone())
            .emit();
        Span {
            telemetry: self.clone(),
            operation,
            trace,
            started: Instant::now(),
            fields: BTreeMap::new(),
            finished: false,
        }
    }

    pub fn dropped_events(&self) -> u64 {
        self.inner.counters.dropped_total.load(Ordering::Relaxed)
    }

    pub fn flush(&self, timeout: Duration) -> bool {
        let (sender, receiver) = mpsc::channel();
        let started = Instant::now();
        if !self.send_control(WriterMessage::Flush(sender), timeout) {
            return false;
        }
        receiver
            .recv_timeout(timeout.saturating_sub(started.elapsed()))
            .unwrap_or(false)
    }

    pub fn shutdown(&self, timeout: Duration) -> bool {
        let (sender, receiver) = mpsc::channel();
        let started = Instant::now();
        // Close admission, then await only producers that already entered enqueue. Every accepted
        // event must precede Shutdown; the receiver cannot silently discard events behind it.
        self.inner
            .producers
            .fetch_or(PRODUCERS_CLOSED, Ordering::AcqRel);
        while self.inner.producers.load(Ordering::Acquire) != PRODUCERS_CLOSED {
            if started.elapsed() >= timeout {
                return false;
            }
            thread::yield_now();
        }
        if !self.send_control(
            WriterMessage::Shutdown(sender),
            timeout.saturating_sub(started.elapsed()),
        ) {
            return false;
        }
        receiver
            .recv_timeout(timeout.saturating_sub(started.elapsed()))
            .unwrap_or(false)
    }

    fn send_control(&self, mut message: WriterMessage, timeout: Duration) -> bool {
        let started = Instant::now();
        loop {
            match self.inner.sender.try_send(message) {
                Ok(()) => return true,
                Err(TrySendError::Disconnected(_)) => return false,
                Err(TrySendError::Full(pending)) => message = pending,
            }
            if started.elapsed() >= timeout {
                return false;
            }
            thread::sleep(Duration::from_millis(1).min(timeout.saturating_sub(started.elapsed())));
        }
    }

    fn base_event(&self, level: Level, event: &'static str, trace: Option<&TraceContext>) -> Event {
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default();
        Event {
            schema_version: SCHEMA_VERSION,
            unix_micros: now.as_micros(),
            monotonic_micros: self.inner.started.elapsed().as_micros(),
            level,
            component: self.inner.component.clone(),
            event,
            pid: std::process::id(),
            process_instance_id: self.inner.process_instance_id.clone(),
            build_version: env!("CARGO_PKG_VERSION"),
            trace_id: trace.map(|value| value.trace_id.0.to_string()),
            span_id: trace.map(|value| value.span_id.0.to_string()),
            parent_span_id: trace
                .and_then(|value| value.parent_span_id)
                .map(|value| value.0.to_string()),
            run_id: trace
                .or(Some(&self.inner.process_trace))
                .and_then(|value| SafeLabel::from_optional(&value.run_id)),
            suite: trace
                .or(Some(&self.inner.process_trace))
                .and_then(|value| SafeLabel::from_optional(&value.suite)),
            task_id: trace
                .or(Some(&self.inner.process_trace))
                .and_then(|value| SafeLabel::from_optional(&value.task_id)),
            episode_id: trace
                .or(Some(&self.inner.process_trace))
                .and_then(|value| SafeLabel::from_optional(&value.episode_id)),
            fields: BTreeMap::new(),
            dropped_before: 0,
            dropped_total: self.dropped_events(),
        }
    }

    fn enqueue(&self, mut event: Event) {
        let counters = &self.inner.counters;
        if self
            .inner
            .producers
            .fetch_update(Ordering::AcqRel, Ordering::Relaxed, |state| {
                (state & PRODUCERS_CLOSED == 0).then_some(state + 1)
            })
            .is_err()
        {
            counters.dropped_pending.fetch_add(1, Ordering::Relaxed);
            counters.dropped_total.fetch_add(1, Ordering::Relaxed);
            return;
        }
        event.dropped_before = counters.dropped_pending.swap(0, Ordering::Relaxed);
        let queued = counters.queued.fetch_add(1, Ordering::Relaxed) + 1;
        match self
            .inner
            .sender
            .try_send(WriterMessage::Event(Box::new(event)))
        {
            Ok(()) => {
                counters
                    .queue_high_water
                    .fetch_max(queued.min(self.inner.queue_capacity), Ordering::Relaxed);
            }
            Err(TrySendError::Full(WriterMessage::Event(event)))
            | Err(TrySendError::Disconnected(WriterMessage::Event(event))) => {
                counters.queued.fetch_sub(1, Ordering::Relaxed);
                counters
                    .dropped_pending
                    .fetch_add(1 + event.dropped_before, Ordering::Relaxed);
                counters.dropped_total.fetch_add(1, Ordering::Relaxed);
            }
            Err(TrySendError::Full(_)) | Err(TrySendError::Disconnected(_)) => unreachable!(),
        }
        self.inner.producers.fetch_sub(1, Ordering::Release);
    }
}

pub struct EventBuilder<'a> {
    telemetry: &'a Telemetry,
    event: Event,
}

impl EventBuilder<'_> {
    fn insert(&mut self, name: &'static str, value: FieldValue) {
        if self.event.fields.len() < MAX_FIELDS || self.event.fields.contains_key(name) {
            self.event.fields.insert(name, value);
        }
    }

    pub fn flag(mut self, name: &'static str, value: bool) -> Self {
        self.insert(name, FieldValue::Bool(value));
        self
    }

    pub fn count(mut self, name: &'static str, value: u64) -> Self {
        self.insert(name, FieldValue::Count(value));
        self
    }

    pub fn signed(mut self, name: &'static str, value: i64) -> Self {
        self.insert(name, FieldValue::Signed(value));
        self
    }

    pub fn measurement(mut self, name: &'static str, value: f64) -> Self {
        if value.is_finite() {
            self.insert(name, FieldValue::Measurement(value));
        }
        self
    }

    pub fn label(mut self, name: &'static str, value: SafeLabel) -> Self {
        self.insert(name, FieldValue::Label(value));
        self
    }

    pub fn emit(self) {
        self.telemetry.enqueue(self.event);
    }
}

pub struct Span {
    telemetry: Telemetry,
    operation: SafeLabel,
    trace: TraceContext,
    started: Instant,
    fields: BTreeMap<&'static str, FieldValue>,
    finished: bool,
}

impl Span {
    pub fn count(&mut self, name: &'static str, value: u64) {
        if self.fields.len() < MAX_FIELDS {
            self.fields.insert(name, FieldValue::Count(value));
        }
    }

    pub fn measurement(&mut self, name: &'static str, value: f64) {
        if value.is_finite() && self.fields.len() < MAX_FIELDS {
            self.fields.insert(name, FieldValue::Measurement(value));
        }
    }

    pub fn finish(mut self, outcome: Outcome, error_code: Option<SafeLabel>) {
        self.emit_end(outcome, error_code);
        self.finished = true;
    }

    fn emit_end(&mut self, outcome: Outcome, error_code: Option<SafeLabel>) {
        let mut event = self
            .telemetry
            .base_event(Level::Info, "span_end", Some(&self.trace));
        event.fields = std::mem::take(&mut self.fields);
        event
            .fields
            .insert("operation", FieldValue::Label(self.operation.clone()));
        event.fields.insert(
            "outcome",
            FieldValue::Label(SafeLabel::new(format!("{outcome:?}").to_ascii_lowercase()).unwrap()),
        );
        event.fields.insert(
            "durationMs",
            FieldValue::Measurement(self.started.elapsed().as_secs_f64() * 1000.0),
        );
        if let Some(code) = error_code {
            event.fields.insert("errorCode", FieldValue::Label(code));
        }
        self.telemetry.enqueue(event);
    }
}

impl Drop for Span {
    fn drop(&mut self) {
        if !self.finished {
            self.emit_end(Outcome::Abandoned, None);
        }
    }
}

pub struct ProcessGuard {
    telemetry: Telemetry,
    clean: bool,
}

impl ProcessGuard {
    pub fn mark_clean(&mut self) {
        self.clean = true;
    }
}

impl Drop for ProcessGuard {
    fn drop(&mut self) {
        let _ = self.telemetry.shutdown(Duration::from_secs(1));
        self.telemetry
            .record_terminal(if self.clean { "clean" } else { "error" }, None);
    }
}

fn stats(counters: &Counters, queue_capacity: usize) -> TelemetryStats {
    TelemetryStats {
        dropped_events: counters.dropped_total.load(Ordering::Relaxed),
        pending_drops: counters.dropped_pending.load(Ordering::Relaxed),
        written_events: counters.written.load(Ordering::Relaxed),
        writer_errors: counters.writer_errors.load(Ordering::Relaxed),
        queue_capacity,
        queue_high_water: counters.queue_high_water.load(Ordering::Relaxed),
    }
}
