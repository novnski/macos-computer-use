# Rust JavaScript migration checkpoint (RM-050)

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
depth/property counts, handles cycles, and does not invoke property getters.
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
`Buffer`, filesystem modules), image emission, or native/browser implementations.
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

## Current-main integration preparation

The RM-050 implementation, prepared integration and final audit commits through
`6c0d781` are replayed in order onto main `232a91e`, after RM-043's workflow merge.
The shared Cargo changes retain both ScreenCaptureKit and the substitution helper.
Server startup handles `--substitution-guard` before initializing MCP or JavaScript,
and the JavaScript isolate uses its own generation tokens within the connection's
lifetime. Native engine requests and observations retain their existing ownership.

The combined router and `rust-foundation` catalog assertion retain the native
batch/wait/workflow tools alongside both JavaScript tools and D3's
`disable_substitutions`. RM-043's admission deadline, cancellation and 65-second
remote cap remain unchanged. A valid D3 option reaches stale-observation validation;
an unknown option is still rejected before reaching the engine. The `rust-capture`
suite now requires its exact native pixels after JavaScript timeout/reset and checks
that captures preserve a JavaScript binding. The connected `rust-type-text-d3` suite
uses observations acquired before each JavaScript timeout/reset for a real guarded
insertion, exact fixture readback, exact preference restoration and journal cleanup.
These additions are VM-only acceptance cases; this preparation does not claim a pass.

The central functional gate is `rust-js rust-foundation rust-workflows rust-observe rust-capture
capture-privacy rust-protected-target rust-blocklist rust-type-text rust-type-text-d2
rust-type-text-d3 rust-app gateway-rust`. Stage the D3 owner-protocol
example as described in `rust-substitutions.md` before syncing the guest. Build and
run the suites centrally; keep existing D3/RM-025A artifacts as historical evidence.
An alternating same-VM main/candidate release performance run remains required by
`evaluation.md` and `RUST-MIGRATION.md`; no latency or token improvement is claimed.
RM-051 still owns browser transport, RM-052 browser site policy, RM-053 browser API
parity and RM-080 the production catalog and binding integration. This branch keeps
the explicit unsupported bridge and does not mark RM-050 complete.
