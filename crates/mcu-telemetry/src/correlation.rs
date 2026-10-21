use mcu_protocol::TraceContext;
use serde_json::{Value, json};

use crate::SafeLabel;

/// Private, versioned MCP metadata; never placed in a tool's argument object.
pub const TRACE_META_KEY: &str = "dev.novnski.macos-computer-use/trace";

pub fn trace_metadata(trace: &TraceContext) -> Value {
    let label = |value: &Option<String>| {
        value
            .as_ref()
            .filter(|value| SafeLabel::is_valid(value))
            .cloned()
    };
    let trace = TraceContext {
        trace_id: trace.trace_id,
        span_id: trace.span_id,
        parent_span_id: trace.parent_span_id,
        run_id: label(&trace.run_id),
        suite: label(&trace.suite),
        task_id: label(&trace.task_id),
        episode_id: label(&trace.episode_id),
    };
    json!({ "version": 1, "trace": trace })
}

pub fn trace_from_metadata(value: &Value) -> Option<TraceContext> {
    if value.as_object()?.len() != 2 || value["version"] != 1 {
        return None;
    }
    let fields = value["trace"].as_object()?;
    if fields.len() > 7
        || fields.iter().any(|(key, value)| {
            !matches!(
                key.as_str(),
                "traceId" | "spanId" | "parentSpanId" | "runId" | "suite" | "taskId" | "episodeId"
            ) || value
                .as_str()
                .is_none_or(|value| !SafeLabel::is_valid(value))
        })
    {
        return None;
    }
    serde_json::from_value(value["trace"].clone()).ok()
}
