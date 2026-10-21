tokio::task_local! {
    static REQUEST_TRACE: TraceContext;
}

fn request_trace() -> TraceContext {
    REQUEST_TRACE.try_with(Clone::clone)
        .unwrap_or_else(|_| TraceContext::root().with_benchmark_env())
}
