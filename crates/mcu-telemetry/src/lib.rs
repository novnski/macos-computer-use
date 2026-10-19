//! Local-only, metadata-only structured telemetry.
//!
//! Producers enqueue events without touching disk. The bounded queue prefers dropping diagnostics
//! over delaying or replaying computer input. String values are restricted to safe labels so typed
//! text, accessibility values, clipboard data, URLs and other user content cannot accidentally be
//! logged through this API.

use std::{
    collections::BTreeMap,
    fs::{self, File, OpenOptions},
    io::{BufWriter, Write},
    os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt},
    path::{Path, PathBuf},
    sync::{
        Arc,
        atomic::{AtomicU64, Ordering},
        mpsc::{self, Receiver, SyncSender, TrySendError},
    },
    thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use mcu_protocol::{Outcome, TraceContext, is_safe_label_byte};
use serde::Serialize;
use thiserror::Error;

const DEFAULT_QUEUE_CAPACITY: usize = 4096;
const DEFAULT_MAX_FILE_BYTES: u64 = 8 * 1024 * 1024;
const DEFAULT_RETAINED_FILES: usize = 8;

#[derive(Debug, Error)]
pub enum TelemetryError {
    #[error("telemetry component is not a safe label")]
    InvalidComponent,
    #[error("telemetry path has no parent directory")]
    MissingParent,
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
    pub fn new(value: impl Into<String>) -> Option<Self> {
        let value = value.into();
        (!value.is_empty() && value.len() <= 128 && value.bytes().all(is_safe_label_byte))
            .then_some(Self(value))
    }

    pub fn from_static(value: &'static str) -> Self {
        Self::new(value).expect("static telemetry label must be safe")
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

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Event {
    schema_version: u8,
    unix_micros: u128,
    monotonic_micros: u128,
    level: Level,
    component: SafeLabel,
    event: &'static str,
    pid: u32,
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
}

fn is_zero(value: &u64) -> bool {
    *value == 0
}

enum WriterMessage {
    Event(Box<Event>),
    Flush(mpsc::Sender<()>),
    Shutdown(mpsc::Sender<()>),
}

struct Inner {
    sender: SyncSender<WriterMessage>,
    dropped: AtomicU64,
    component: SafeLabel,
    started: Instant,
}

#[derive(Clone)]
pub struct Telemetry {
    inner: Arc<Inner>,
}

impl Telemetry {
    pub fn start(config: TelemetryConfig) -> Result<Self, TelemetryError> {
        if let Some(path) = &config.file {
            prepare_parent(path)?;
        }
        let (sender, receiver) = mpsc::sync_channel(config.queue_capacity.max(1));
        let inner = Arc::new(Inner {
            sender,
            dropped: AtomicU64::new(0),
            component: config.component.clone(),
            started: Instant::now(),
        });
        thread::Builder::new()
            .name(format!("mcu-telemetry-{}", std::process::id()))
            .spawn(move || writer_loop(receiver, config))?;
        Ok(Self { inner })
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
        self.inner.dropped.load(Ordering::Relaxed)
    }

    pub fn flush(&self, timeout: Duration) -> bool {
        let (sender, receiver) = mpsc::channel();
        if self
            .inner
            .sender
            .send(WriterMessage::Flush(sender))
            .is_err()
        {
            return false;
        }
        receiver.recv_timeout(timeout).is_ok()
    }

    pub fn shutdown(&self, timeout: Duration) -> bool {
        let (sender, receiver) = mpsc::channel();
        if self
            .inner
            .sender
            .send(WriterMessage::Shutdown(sender))
            .is_err()
        {
            return false;
        }
        receiver.recv_timeout(timeout).is_ok()
    }

    fn base_event(&self, level: Level, event: &'static str, trace: Option<&TraceContext>) -> Event {
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default();
        Event {
            schema_version: 1,
            unix_micros: now.as_micros(),
            monotonic_micros: self.inner.started.elapsed().as_micros(),
            level,
            component: self.inner.component.clone(),
            event,
            pid: std::process::id(),
            trace_id: trace.map(|value| value.trace_id.0.to_string()),
            span_id: trace.map(|value| value.span_id.0.to_string()),
            parent_span_id: trace
                .and_then(|value| value.parent_span_id)
                .map(|value| value.0.to_string()),
            run_id: trace
                .and_then(|value| value.run_id.clone())
                .and_then(SafeLabel::new),
            suite: trace
                .and_then(|value| value.suite.clone())
                .and_then(SafeLabel::new),
            task_id: trace
                .and_then(|value| value.task_id.clone())
                .and_then(SafeLabel::new),
            episode_id: trace
                .and_then(|value| value.episode_id.clone())
                .and_then(SafeLabel::new),
            fields: BTreeMap::new(),
            dropped_before: 0,
        }
    }

    fn enqueue(&self, mut event: Event) {
        event.dropped_before = self.inner.dropped.swap(0, Ordering::Relaxed);
        match self
            .inner
            .sender
            .try_send(WriterMessage::Event(Box::new(event)))
        {
            Ok(()) => {}
            Err(TrySendError::Full(WriterMessage::Event(event)))
            | Err(TrySendError::Disconnected(WriterMessage::Event(event))) => {
                self.inner
                    .dropped
                    .fetch_add(1 + event.dropped_before, Ordering::Relaxed);
            }
            Err(TrySendError::Full(_)) | Err(TrySendError::Disconnected(_)) => unreachable!(),
        }
    }
}

pub struct EventBuilder<'a> {
    telemetry: &'a Telemetry,
    event: Event,
}

impl EventBuilder<'_> {
    pub fn flag(mut self, name: &'static str, value: bool) -> Self {
        self.event.fields.insert(name, FieldValue::Bool(value));
        self
    }

    pub fn count(mut self, name: &'static str, value: u64) -> Self {
        self.event.fields.insert(name, FieldValue::Count(value));
        self
    }

    pub fn signed(mut self, name: &'static str, value: i64) -> Self {
        self.event.fields.insert(name, FieldValue::Signed(value));
        self
    }

    pub fn measurement(mut self, name: &'static str, value: f64) -> Self {
        if value.is_finite() {
            self.event
                .fields
                .insert(name, FieldValue::Measurement(value));
        }
        self
    }

    pub fn label(mut self, name: &'static str, value: SafeLabel) -> Self {
        self.event.fields.insert(name, FieldValue::Label(value));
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
        self.fields.insert(name, FieldValue::Count(value));
    }

    pub fn measurement(&mut self, name: &'static str, value: f64) {
        if value.is_finite() {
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

fn prepare_parent(path: &Path) -> Result<(), TelemetryError> {
    let parent = path.parent().ok_or(TelemetryError::MissingParent)?;
    let existed = parent.exists();
    fs::create_dir_all(parent)?;
    if !existed {
        fs::set_permissions(parent, fs::Permissions::from_mode(0o700))?;
    }
    let metadata = parent.metadata()?;
    // SAFETY: `geteuid` has no parameters, returns process metadata and cannot invalidate memory.
    let effective_user = unsafe { libc::geteuid() };
    if !metadata.is_dir() || metadata.uid() != effective_user || metadata.mode() & 0o077 != 0 {
        return Err(TelemetryError::Io(std::io::Error::new(
            std::io::ErrorKind::PermissionDenied,
            "telemetry directory must be owned by the current user and mode 0700",
        )));
    }
    Ok(())
}

fn writer_loop(receiver: Receiver<WriterMessage>, config: TelemetryConfig) {
    let mut file = config
        .file
        .as_deref()
        .and_then(|path| open_log(path).map_err(report_writer_error).ok());
    let mut bytes = file
        .as_ref()
        .and_then(|writer| writer.get_ref().metadata().ok())
        .map_or(0, |metadata| metadata.len());

    while let Ok(message) = receiver.recv() {
        match message {
            WriterMessage::Event(event) => {
                let mut encoded = match serde_json::to_vec(&event) {
                    Ok(value) => value,
                    Err(error) => {
                        report_writer_error(error);
                        continue;
                    }
                };
                encoded.push(b'\n');
                if config.stderr {
                    let _ = std::io::stderr().lock().write_all(&encoded);
                }
                if let (Some(path), Some(writer)) = (config.file.as_deref(), file.as_mut()) {
                    if bytes.saturating_add(encoded.len() as u64) > config.max_file_bytes {
                        if let Err(error) = writer.flush() {
                            report_writer_error(error);
                        }
                        drop(file.take());
                        if let Err(error) = rotate(path, config.retained_files) {
                            report_writer_error(error);
                        }
                        file = open_log(path).map_err(report_writer_error).ok();
                        bytes = 0;
                    }
                    if let Some(writer) = file.as_mut() {
                        match writer.write_all(&encoded) {
                            Ok(()) => bytes = bytes.saturating_add(encoded.len() as u64),
                            Err(error) => report_writer_error(error),
                        }
                    }
                }
            }
            WriterMessage::Flush(done) => {
                if let Some(writer) = file.as_mut() {
                    let _ = writer.flush();
                }
                let _ = std::io::stderr().lock().flush();
                let _ = done.send(());
            }
            WriterMessage::Shutdown(done) => {
                if let Some(writer) = file.as_mut() {
                    let _ = writer.flush();
                }
                let _ = done.send(());
                break;
            }
        }
    }
}

fn open_log(path: &Path) -> Result<BufWriter<File>, std::io::Error> {
    let file = OpenOptions::new()
        .create(true)
        .append(true)
        .mode(0o600)
        .open(path)?;
    file.set_permissions(fs::Permissions::from_mode(0o600))?;
    Ok(BufWriter::new(file))
}

fn rotate(path: &Path, retained: usize) -> Result<(), std::io::Error> {
    if retained == 0 {
        match fs::remove_file(path) {
            Ok(()) => return Ok(()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(error) => return Err(error),
        }
    }
    let oldest = rotated_path(path, retained);
    let _ = fs::remove_file(oldest);
    for index in (1..retained).rev() {
        let from = rotated_path(path, index);
        let to = rotated_path(path, index + 1);
        match fs::rename(from, to) {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(error),
        }
    }
    match fs::rename(path, rotated_path(path, 1)) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error),
    }
}

fn rotated_path(path: &Path, index: usize) -> PathBuf {
    let mut value = path.as_os_str().to_owned();
    value.push(format!(".{index}"));
    PathBuf::from(value)
}

fn report_writer_error(error: impl std::fmt::Display) {
    let sanitized = error
        .to_string()
        .chars()
        .filter(|character| character.is_ascii_alphanumeric() || "._:- ".contains(*character))
        .take(240)
        .collect::<String>();
    let _ = writeln!(
        std::io::stderr(),
        "{{\"schemaVersion\":1,\"level\":\"error\",\"component\":\"telemetry\",\"event\":\"writer_error\",\"error\":{}}}",
        serde_json::to_string(&sanitized).unwrap_or_else(|_| "\"serialization_error\"".into())
    );
}
