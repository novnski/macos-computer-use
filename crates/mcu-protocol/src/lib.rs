//! Shared, bounded protocol primitives for every macOS Computer Use process.
//!
//! This crate deliberately contains no macOS or MCP implementation. Keeping framing, deadlines,
//! correlation and error envelopes here prevents each process boundary from inventing subtly
//! different timeout and uncertain-outcome behavior.

pub mod engine;

use std::{
    collections::BTreeMap,
    io::Write,
    time::{Duration, Instant},
};

use memchr::memchr;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use thiserror::Error;
use uuid::Uuid;

/// Matches the existing gateway ceiling. Image results can be large, but a broken peer must not
/// make a process buffer without limit.
pub const DEFAULT_MAX_FRAME_BYTES: usize = 32 * 1024 * 1024;

#[derive(Debug, Error)]
pub enum ProtocolError {
    #[error("protocol frame exceeds {limit} bytes")]
    FrameTooLarge { limit: usize },
    #[error("protocol frame is not valid JSON: {0}")]
    InvalidJson(#[from] serde_json::Error),
    #[error("protocol I/O failed: {0}")]
    Io(#[from] std::io::Error),
}

/// Incremental newline-delimited JSON decoder with one bound across complete and partial frames.
/// It accepts arbitrary transport chunking and never retains bytes before the last emitted frame.
#[derive(Debug)]
pub struct JsonLines {
    buffer: Vec<u8>,
    max_frame_bytes: usize,
}

impl Default for JsonLines {
    fn default() -> Self {
        Self::new(DEFAULT_MAX_FRAME_BYTES)
    }
}

impl JsonLines {
    pub fn new(max_frame_bytes: usize) -> Self {
        assert!(max_frame_bytes > 0, "frame limit must be positive");
        Self {
            buffer: Vec::new(),
            max_frame_bytes,
        }
    }

    pub fn push(&mut self, chunk: &[u8]) -> Result<Vec<Value>, ProtocolError> {
        if self.buffer.len().saturating_add(chunk.len()) > self.max_frame_bytes
            && !chunk.contains(&b'\n')
        {
            return Err(ProtocolError::FrameTooLarge {
                limit: self.max_frame_bytes,
            });
        }

        self.buffer.extend_from_slice(chunk);
        let mut values = Vec::new();
        let mut consumed = 0;
        while let Some(relative) = memchr(b'\n', &self.buffer[consumed..]) {
            let end = consumed + relative;
            let frame = &self.buffer[consumed..end];
            if frame.len() > self.max_frame_bytes {
                return Err(ProtocolError::FrameTooLarge {
                    limit: self.max_frame_bytes,
                });
            }
            values.push(serde_json::from_slice(frame)?);
            consumed = end + 1;
        }

        if consumed > 0 {
            self.buffer.drain(..consumed);
        }
        if self.buffer.len() > self.max_frame_bytes {
            return Err(ProtocolError::FrameTooLarge {
                limit: self.max_frame_bytes,
            });
        }
        Ok(values)
    }

    pub fn pending_bytes(&self) -> usize {
        self.buffer.len()
    }
}

pub fn write_json_line(
    writer: &mut impl Write,
    value: &impl Serialize,
) -> Result<(), ProtocolError> {
    serde_json::to_writer(&mut *writer, value)?;
    writer.write_all(b"\n")?;
    Ok(())
}

#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq, Serialize, Deserialize)]
#[serde(transparent)]
pub struct TraceId(pub Uuid);

#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq, Serialize, Deserialize)]
#[serde(transparent)]
pub struct SpanId(pub Uuid);

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TraceContext {
    pub trace_id: TraceId,
    pub span_id: SpanId,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent_span_id: Option<SpanId>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub run_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub suite: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub task_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub episode_id: Option<String>,
}

impl TraceContext {
    pub fn root() -> Self {
        Self {
            trace_id: TraceId(Uuid::new_v4()),
            span_id: SpanId(Uuid::new_v4()),
            parent_span_id: None,
            run_id: None,
            suite: None,
            task_id: None,
            episode_id: None,
        }
    }

    pub fn child(&self) -> Self {
        Self {
            trace_id: self.trace_id,
            span_id: SpanId(Uuid::new_v4()),
            parent_span_id: Some(self.span_id),
            run_id: self.run_id.clone(),
            suite: self.suite.clone(),
            task_id: self.task_id.clone(),
            episode_id: self.episode_id.clone(),
        }
    }

    /// Benchmark identifiers are labels, not user content. Invalid or very large environment
    /// values are discarded rather than copied into diagnostic files.
    pub fn with_benchmark_env(mut self) -> Self {
        self.run_id = safe_env("MACOS_COMPUTER_USE_RUN_ID");
        self.suite = safe_env("MACOS_COMPUTER_USE_SUITE");
        self.task_id = safe_env("MACOS_COMPUTER_USE_TASK_ID");
        self.episode_id = safe_env("MACOS_COMPUTER_USE_EPISODE_ID");
        self
    }
}

fn safe_env(name: &str) -> Option<String> {
    std::env::var(name)
        .ok()
        .filter(|value| value.len() <= 128 && value.bytes().all(is_safe_label_byte))
}

pub fn is_safe_label_byte(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b':' | b'/' | b'-' | b'@')
}

/// Absolute operation budget backed by a monotonic clock. Recomputing a relative timeout at each
/// hop would let queueing and retries exceed the caller's original budget.
#[derive(Clone, Copy, Debug)]
pub struct Deadline {
    at: Instant,
}

impl Deadline {
    pub fn after(duration: Duration) -> Self {
        Self {
            at: Instant::now() + duration,
        }
    }

    pub fn remaining(self) -> Option<Duration> {
        self.at.checked_duration_since(Instant::now())
    }

    pub fn is_expired(self) -> bool {
        self.remaining().is_none_or(|remaining| remaining.is_zero())
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Outcome {
    Success,
    Refused,
    Cancelled,
    Timeout,
    Crash,
    Error,
    Unknown,
    Abandoned,
}

/// Stable error information that can cross process boundaries. `message` is returned to the client
/// but must never be copied into telemetry; telemetry records `code` only.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ErrorEnvelope {
    pub code: String,
    pub message: String,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub details: BTreeMap<String, Value>,
    #[serde(default)]
    pub outcome_unknown: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Reply<T> {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data: Option<T>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<ErrorEnvelope>,
}

impl<T> Reply<T> {
    pub fn success(data: T) -> Self {
        Self {
            ok: true,
            data: Some(data),
            error: None,
        }
    }

    pub fn failure(error: ErrorEnvelope) -> Self {
        Self {
            ok: false,
            data: None,
            error: Some(error),
        }
    }
}
