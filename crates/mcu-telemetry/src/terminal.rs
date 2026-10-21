use std::{
    fs::File,
    io::Write,
    path::Path,
    sync::{
        Arc, OnceLock,
        atomic::{AtomicBool, Ordering},
    },
    time::{Instant, SystemTime, UNIX_EPOCH},
};

use mcu_protocol::TraceContext;
use serde_json::json;

use crate::{Counters, SCHEMA_VERSION, SafeLabel, TelemetryConfig, acquire_owner, open_log, stats};

const MAX_TERMINAL_BYTES: u64 = 64 * 1024;
static EXIT_WRITER: OnceLock<TerminalWriter> = OnceLock::new();

extern "C" fn process_exit() {
    if let Some(writer) = EXIT_WRITER.get() {
        writer.record("unknown", None);
    }
}

#[derive(Clone)]
pub(crate) struct TerminalWriter(Arc<Inner>);

struct Inner {
    _owners: Vec<File>,
    file: Option<File>,
    stderr: bool,
    component: SafeLabel,
    instance: String,
    trace: TraceContext,
    counters: Arc<Counters>,
    queue_capacity: usize,
    emitted: AtomicBool,
    started: Instant,
}

impl TerminalWriter {
    pub(crate) fn new(
        config: &TelemetryConfig,
        instance: String,
        trace: TraceContext,
        counters: Arc<Counters>,
        owner: Option<File>,
    ) -> Result<Self, std::io::Error> {
        let mut owners = owner.into_iter().collect::<Vec<_>>();
        let file = config
            .file
            .as_deref()
            .map(|path| {
                let mut value = path.as_os_str().to_owned();
                value.push(".terminal.jsonl");
                owners.push(acquire_owner(Path::new(&value)).map_err(|_| {
                    std::io::Error::new(
                        std::io::ErrorKind::PermissionDenied,
                        "terminal file is not exclusively owned",
                    )
                })?);
                let file = open_log(Path::new(&value))?
                    .into_inner()
                    .map_err(|error| error.into_error())?;
                // Trace ownership is held. Keep earlier exits bounded; hold the descriptor open so
                // the panic path does not have to reopen a file or acquire the queue's locks.
                if file.metadata()?.len() >= MAX_TERMINAL_BYTES {
                    file.set_len(0)?;
                }
                Ok::<_, std::io::Error>(file)
            })
            .transpose()?;
        Ok(Self(Arc::new(Inner {
            _owners: owners,
            file,
            stderr: config.stderr,
            component: config.component.clone(),
            instance,
            trace,
            counters,
            queue_capacity: config.queue_capacity,
            emitted: AtomicBool::new(false),
            started: Instant::now(),
        })))
    }

    pub(crate) fn install_panic_hook(&self) {
        if EXIT_WRITER.set(self.clone()).is_ok() {
            // SAFETY: the callback has static lifetime, takes no pointers and cannot be unloaded.
            // C exit handlers also run for std::process::exit, which skips Rust destructors.
            let _ = unsafe { libc::atexit(process_exit) };
        }
        let writer = self.clone();
        // Panic payloads, source paths and backtraces can contain private data. The preopened
        // descriptor bypasses the queue and works with the release profile's panic=abort.
        std::panic::set_hook(Box::new(move |_| writer.record("panic", None)));
    }

    pub(crate) fn record(&self, reason: &'static str, trace: Option<&TraceContext>) {
        if self.0.emitted.swap(true, Ordering::AcqRel) {
            return;
        }
        let reason = match reason {
            "clean" | "error" | "panic" | "shutdown" => reason,
            _ => "unknown",
        };
        let trace = trace.unwrap_or(&self.0.trace);
        let labels = |value: &Option<String>| value.clone().and_then(SafeLabel::new);
        let record = json!({
            "schemaVersion": SCHEMA_VERSION,
            "unixMicros": SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_micros(),
            "monotonicMicros": self.0.started.elapsed().as_micros(),
            "level": if reason == "clean" { "info" } else { "error" },
            "component": self.0.component,
            "event": if reason == "panic" { "process_panic" } else { "process_exit" },
            "pid": std::process::id(),
            "processInstanceId": self.0.instance,
            "buildVersion": env!("CARGO_PKG_VERSION"),
            "traceId": trace.trace_id.0,
            "spanId": trace.span_id.0,
            "parentSpanId": trace.parent_span_id.map(|value| value.0),
            "runId": labels(&trace.run_id), "suite": labels(&trace.suite),
            "taskId": labels(&trace.task_id), "episodeId": labels(&trace.episode_id),
            "reason": reason,
            "stats": stats(&self.0.counters, self.0.queue_capacity),
        });
        let Ok(mut encoded) = serde_json::to_vec(&record) else {
            return;
        };
        encoded.push(b'\n');
        if let Some(mut file) = self.0.file.as_ref() {
            let _ = file.write_all(&encoded);
            let _ = file.sync_data();
        }
        if self.0.stderr {
            let _ = std::io::stderr().lock().write_all(&encoded);
        }
    }
}
