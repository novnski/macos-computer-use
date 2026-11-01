tokio::task_local! {
    static REQUEST_TRACE: TraceContext;
    static REQUEST_DEADLINE: std::time::Instant;
    static REQUEST_BATCH_PROGRESS: Option<BatchProgressSlot>;
}

// Shared only by one MCP call and its engine request. A dropped update is safer than
// delaying an input; the next step replaces it with newer actual state.
type BatchProgressSlot = Arc<std::sync::Mutex<Option<(mcu_engine::BatchProgress, std::time::Instant)>>>;


fn request_trace() -> TraceContext {
    REQUEST_TRACE.try_with(Clone::clone)
        .unwrap_or_else(|_| TraceContext::root().with_benchmark_env())
}

fn incoming_request_trace(
    request: &rmcp::model::CallToolRequestParams,
    context: &rmcp::service::RequestContext<rmcp::RoleServer>,
) -> TraceContext {
    // rmcp moves wire-level params._meta into RequestContext during deserialization. Keep
    // the params fallback for direct handler construction, but prefer the actual wire context.
    context
        .meta
        .get(mcu_telemetry::TRACE_META_KEY)
        .or_else(|| {
            request
                .meta
                .as_ref()
                .and_then(|meta| meta.get(mcu_telemetry::TRACE_META_KEY))
        })
        .and_then(mcu_telemetry::trace_from_metadata)
        .map(|trace| trace.child())
        .unwrap_or_else(|| TraceContext::root().with_benchmark_env())
}
