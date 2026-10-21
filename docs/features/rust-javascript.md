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

## Integrated current-main checkpoint

The prepared RM-050 chain was replayed onto `e00fb41` and integrated through `a6786dc`.
The shared Cargo changes retain ScreenCaptureKit, the substitution helper and telemetry schema 2.
Server startup still dispatches `--substitution-guard` before MCP or JavaScript initialization.
The JavaScript isolate uses generation/reset tokens inside the connection lifetime; stdin EOF now
cancels that lifetime from the transport's own `AsyncRead` boundary before RMCP drains handlers.
The engine's two `SessionDisconnected` cleanup paths and native ownership remain independent.

Incoming MCP metadata parents fixed-label `mcp.rust_js` and `mcp.rust_js_reset` spans. The VM
correlation case proves two concurrent success traces plus error, timeout and reset outcomes. The
first integrated VM run exposed and fixed a leading-comment automatic-semicolon-insertion bug in
the embedded bootstrap. A second failure exposed the old raw-FD stdin watcher: an active CPU cell
fell through to the client's two-second forced teardown. The transport-owned EOF fix returns the
cancelled cell and exits its server in 185ms. The final `rust-js` result contains 92 cases and no
stderr across its main, correlation and peer connections.

The combined router/catalog retain telemetry, menu, display/recording, workflow and D3 schemas
alongside both JavaScript tools. Capture requires exact native pixels after JS timeout/reset and
then proves its binding survived. Connected D3 uses observations acquired before each JS
timeout/reset for guarded insertion, exact readback, exact preference restoration and journal
cleanup. The exact-head core gate on `mcu-macos-27b` passes at
`~/Library/Caches/mcu-vm/mcu-macos-27b/out/2026-10-21T18-42-55-161Z/summary.json`:
`rust-js` 3s, `rust-telemetry` 9s, `rust-foundation` 0s and `gateway-rust` 64s.

The wider native group at `18-01-55-301Z` passes telemetry, foundation, gateway, workflows,
D1/D2/D3 and the app; its only zero-window observe fixture failure passes isolated at
`18-07-22-236Z`. The capture/transport group at `18-08-39-402Z` passes nine of twelve suites.
Its three pre-existing native publication/timing failures pass without code changes: capture at
`18-12-58-810Z`, menus at `18-14-29-104Z`, and lifecycle after a cold guest boot at
`18-18-19-843Z`. No single all-green combined artifact is claimed.

Clean same-boot action performance runs use baseline `e00fb41` at `18-35-00-048Z` and candidate
`a6786dc` at `18-39-00-902Z`, 105/105 passing samples each on VM boot
`b7268294a05a13c0`. The checked-in same-contract gate passes with distinct server hashes. Candidate
versus baseline wall p50/p95 changes in milliseconds are: immediate +1.6/-1.6, unchanged +2.9/+8.3,
delayed +2.1/+4.9, hung-first +4.0/-4.6 and hung-later -1.3/-2.6. This is native-action
non-regression evidence, not the startup/idle CPU/memory report owned by RM-072.

RM-050 remains pending because these tools are still migration-only (`mcu_rust_js` and reset),
the bridge intentionally returns `unsupported_api`, and the production `js` catalog is unchanged.
RM-051 owns browser transport, RM-052 browser site policy, RM-053 browser API parity and RM-080
production catalog/binding publication. Their absence is explicit and is not papered over by the
passing embedded-runtime checkpoint.
