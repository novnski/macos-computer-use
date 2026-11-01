# Production catalog compatibility failure inventory

Written before the production catalog implementation. No host UI or native fixture is run.

1. A connected client receives migration tools, an unknown profile silently broadens the catalog,
   or a listed operation has a different input schema from the public TypeScript catalog.
2. A supported public operation is dropped during migration, an unavailable operation fabricates
   success, or an accepted option is silently ignored. Every retained gap needs an explicit error
   and must keep full cutover acceptance open.
3. Direct MCP clients lose images because structuredContent wins over content; an Executor-style
   gateway client receives base64 text instead of a private image file. Session files collide,
   escape their owner, outlive disconnect, or vanish before the client can inspect them.
4. Native refs or images cross JS generations or MCP sessions. Reset/disconnect cancels a different
   owner's work, permits background work, or replays an action with uncertain delivery.
5. Legacy code fails because title/timeout/emit/summary options have different semantics,
   re-declaration/promise/image results differ, or Node/Playwright APIs are implied to exist.
6. Production adapters bypass the app-owned engine, policy, input gate, cancellation or deadline;
   a failure is converted into success or an image/capture is paired with foreign authority.
7. An Executor connection gets a fresh session on every execute call, while code mistakenly claims
   state persisted. Gateway session_open/session_id/js/js_reset/turn_ended/session_close must work
   across independent clients and preserve sibling ownership.

Acceptance uses real stdio/gateway processes in the existing VM, compares the whole public catalog,
retains machine-readable assertions and representative image artifacts, and identifies unsupported
legacy capabilities explicitly. Build and VM execution are owned by the integrating root task.

## Raw worker transport extension (before implementation)

8. NativeWorker's flattened JSON line protocol is accidentally interpreted as MCP, its native
   result loses paired image bytes, aliases change semantics, or the bridge starts an embedded
   engine under an unsigned process identity. All routes must reuse the production adapters.
9. A daemon connection inherits another client's refs, wait cancellation or activity metadata;
   partial lines grow without bounds, writes interleave, duplicate IDs are accepted, or EOF leaves
   tasks detached. Cancellation may never replay an admitted action.
10. The canonical session is registered after browser/native resources exist or disconnected before
    JS, browser sockets, profiles and pending requests settle. Failed cleanup must retain its lease.
11. Worker startup/daemon aliases ignore app-owned readiness; raw permissions invent app PID/buildId.
    Forward the actual Lifecycle status and fail closed when the real app cannot answer.
