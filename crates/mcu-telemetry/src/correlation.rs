use mcu_protocol::TraceContext;
use serde_json::{Value, json};

use crate::SafeLabel;

/// Private, versioned MCP metadata; never placed in a tool's argument object.
pub const TRACE_META_KEY: &str = "dev.novnski.macos-computer-use/trace";

pub fn trace_metadata(trace: &TraceContext) -> Value {
    let mut trace = trace.clone();
    for label in [
        &mut trace.run_id,
        &mut trace.suite,
        &mut trace.task_id,
        &mut trace.episode_id,
    ] {
        if label
            .as_ref()
            .is_some_and(|label| SafeLabel::new(label.clone()).is_none())
        {
            *label = None;
        }
    }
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
                .is_none_or(|value| SafeLabel::new(value).is_none())
        })
    {
        return None;
    }
    serde_json::from_value(value["trace"].clone()).ok()
}
