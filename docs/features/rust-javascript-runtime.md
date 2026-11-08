# Embedded JavaScript runtime contract and historical verification

This records the previously verified runtime foundation. See the
[current native/browser integration checkpoint](rust-javascript.md) for newer bindings.

## Previously verified runtime checkpoint

`mcu-js` embeds pinned **rquickjs 0.14.0** and its bundled QuickJS-NG C engine. The
binding and engine are MIT licensed. Cargo.lock pins the source checksums; builds
compile bundled C and never fetch a JavaScript runtime at startup. The server does
not launch Node, Bun, a shell, or another evaluator process. This is an explicit
migration checkpoint: it does not replace the production `js` catalog.

The Rust MCP process exposes `mcu_rust_js({code, timeout_ms?})` and
`mcu_rust_js_reset({})`. Each connection owns a dedicated isolate thread and a
bounded queue of 32 cells. Globals and top-level var/let/const, destructuring,
functions, and classes persist; declarations can be repeated in later cells.
The small declaration scanner is a dependency-free port of `src/repl-hoist.ts`.
It preserves nested function scopes, strings, templates, comments and regexes,
and supports the production cell-level `return` convention. It is not a full
JavaScript parser; QuickJS performs syntax validation after rewriting.

Cells return synchronous completion values and settled promises, including
top-level await. QuickJS-NG's async global evaluator returns a `{value}` envelope;
the pinned adapter unwraps that envelope and then uses `Promise.resolve` to settle
the final value, including arbitrary thenables and throwing `then` getters/proxies.
Thrown values, syntax errors, and rejected promises become prompt
`javascript_exception` errors. Unhandled promise rejections are reported as
background errors after draining the cell's jobs; attaching a handler in that same
drain does not produce a false failure. Timer callbacks also assimilate thenables.
Output from `console` and `nodeRepl.write` shares
a 24 KiB UTF-8 byte limit and a truncation notice. Object inspection has bounded
depth/property counts, handles cycles, and does not invoke property getters. That
inspected text is for reading and is not JSON, so a caller that parses a cell's output
writes `JSON.stringify(value)`. A cell that read app content also gets a separate
`[macOS Computer Use]` data notice block before its output.
Private scanner, inspection, Promise and timer operations retain their original
built-ins; private Promise chains also use a frozen internal species. Changing
public prototypes cannot retain old timers, intercept private microtask scheduling,
or replace argument validation. Functions print as `[Function]` without coercion
hooks. Timer callbacks are invoked with an undefined receiver rather than the
private timer record.
Code is capped at 256 KiB, the heap at 64 MiB, and the native stack at 512 KiB.

Deadlines cover queue time and execution (default 30 seconds, clamped to 1–300000
ms). The interpreter interrupt hook checks deadlines, MCP cancellation, connection
lifetime and the current generation, including inside CPU loops. Timers and
promise jobs use that same control. A reset invalidates running and queued cells
immediately; a timeout or active cancellation advances the generation before its
terminal reply. Cancelled queued cells never run and do not cancel their active
predecessor. A failed generation is dropped, so fresh calls get a fresh context.
There is no retry path. A client must observe before deciding to repeat an effect.
Session destruction closes its queue, cancels its lifetime and joins its isolate
thread, so an executing evaluator is never detached from its owner.

Timers exist to settle the active cell. On success or error, the cell clears its
remaining timers and drains its microtasks before replying. A cell that still owns
unresolved promises is refused with `background_work_refused` and resets its
generation before replying. This checkpoint deliberately does not support saving
a pending resolver for a later cell: its old continuation must not inherit that
later cell's output or bridge authority. Settled promises and ordinary bindings
remain persistent. No callback runs after a terminal response. This checkpoint has
no `FinalizationRegistry` because garbage-collection callbacks have no cell lifetime;
the engine also refuses blocking `Atomics.wait`. It has no Node compatibility APIs (`require`, `process`,
`Buffer`, filesystem modules), image emission, or native/browser implementations at the
historical checkpoint. The native-read candidate above extends that explicit boundary.
Those calls fail explicitly with `unsupported_api`; they cannot silently enter
the legacy TypeScript controller. It is an execution environment, not a security
sandbox for hostile JavaScript.

`JsBridge::call(method, args, &JsCallContext)` is the binding boundary. It receives
the exact method and JSON arguments, a deadline, MCP/lifetime/reset cancellation
tokens, generation, and `check()`. Adapters must honor every control while blocked,
settle before returning, and never replay a request. A captured Tokio handle may
drive RM-051's async browser transport from the isolate thread. Method policy and
native/browser ownership stay in their owning crates; no browser implementation
is embedded here. Binding method names contain 1–256 UTF-8 bytes. JSON bridge
arguments and results each have a 1 MiB limit. Arguments contain plain objects
(including null-prototype objects), dense arrays and JSON primitives, nested at
most 64 levels. Serialization reads enumerable own data descriptors, ignores
inherited JSON hooks, and refuses enumerable getters/functions (including own
`toJSON`), nonplain objects, sparse arrays, enumerable symbol keys, cycles, BigInt,
non-finite numbers and values that JSON would otherwise silently omit. Errors do
not echo the method or arguments. These checks run before the adapter receives a call.

`rust-js` is a VM-only real-MCP-process E2E suite. It covers persistent/repeated
bindings, rewrite scopes, completion/promise/error behavior, timers and recovery,
UTF-8 output limits, connection isolation, absent Node APIs, unsupported bindings,
CPU timeout, reset/timeout/active-cancellation queue invalidation and queued-only
cancellation. Review coverage adds final/timer thenables, throwing proxies,
detached versus handled rejections, unresolved-continuation refusal, serialization
and trace privacy, unsupported image data URLs, heap/stack recovery, prototype
mutation between cells, private timer cleanup, Promise/inspection interception,
timer receiver isolation, and bridge method/depth/size/data-descriptor limits.
Acceptance records and trace paths are retained in
`artifacts/rust-js-<stamp>/result.json`, including failed runs. Repeat with:

```sh
"$HOME/Library/Application Support/macos-computer-use/e2e-lock.sh" \
  bun scripts/vm-e2e.ts run mcu-macos-27 rust-js rust-foundation
```

The central integration lane owns VM execution. Static compilation does not
certify these runtime cases; the VM artifact remains the acceptance evidence.
The artifact handler also covers the MCP startup/initialize handshake and records
stderr and trace paths for every constructed connection, including a peer whose
handshake fails. Peer connections are registered for cleanup and diagnostics before
their handshake starts. A failed startup is never reported as a completed cell run.

## Cell order within one connection (2026-11-08)

Cells from one MCP connection run in the order their requests arrived. A later cell may use an
earlier cell's definitions, so two calls from one client must never swap. Different connections
are never serialized against each other: each has its own isolate and its own order.

### Failure inventory (written before implementation)

1. Two `js` calls arrive in order A, B, but B's handler reaches the isolate queue first. B then
   runs without A's definitions (`ReferenceError`) or acts before A. `rust-publication-authority`
   failed this way once at its "failed-queued" scenario (W1, PR #22).
2. An earlier call that is cancelled, refused, or never reaches its handler keeps its place, so
   every later cell on that connection waits forever.
3. Ordering waits for an earlier cell to finish, not just to be queued. The queued cell then can
   no longer start the moment the running cell ends, which changes the cleanup-race contract.
4. Ordering blocks other connections, or orders requests that are not cells.
5. A reset or the cell-lock wait lets a later cell overtake an earlier one.
6. A cancelled waiting cell still enters the queue.

### Contract

The connection's transport sees requests in arrival order and records each `js` and
`mcu_rust_js` call in a per-connection queue. A cell's handler waits until its request is the
oldest one recorded, then takes the cell lock and queues its job with the isolate, which happens
synchronously, and only then passes the turn on. It does not wait for the cell to finish. A
request leaves the queue when its handler passes the turn or ends for any reason, when it is
cancelled, or when its response is written. A waiting cell whose request is cancelled stops
waiting and never queues. A request the transport did not record, such as one on a connection
without the tracked transport, is not ordered.
