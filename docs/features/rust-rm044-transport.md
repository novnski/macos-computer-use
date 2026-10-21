# RM-044 transport and MCP failure contract

Failure inventory, recorded before this fix:

- A menu invocation or lifecycle action can occupy the eighth engine connection. If seven
  unfinished peers fill the other slots, a separate cancel frame is refused before parsing.
  Cancelling the active request must close its own socket and retire host dispatch authority.
- A real menu/lifecycle mutation can succeed while its reply is lost, oversized, malformed or
  mismatched. Once sending its frame begins, transport failure is an unknown delivery outcome,
  with explicit observe/no-replay guidance. Connect/preflight errors remain distinct.
- Menu list and invoke share one MCP tool. Its hints must describe the most powerful operation:
  arbitrary enabled commands may destroy app data or contact external services.
- Native fixture state, original replies, proxy receipts and host terminal traces must establish
  the outcome. A client abort alone cannot establish cancellation at the native engine.
- A correct correlation ID with the wrong response variant is still a lost mutation handoff;
  neither a direct socket client nor MCP may report that unrelated response as success.
- Cancellation can return while an embedded blocking task is still executing a mutation. A
  five-second wait expiring cannot prove nothing was sent. A task that has not entered after its
  control was cancelled remains provably unable to dispatch; otherwise retain an unknown outcome.

## Implementation

`MenuInvoke` and `SystemAction` now use the same active-socket cancellation watcher as native
workflows. A separate cancel send is best-effort: its connection error cannot replace the original
request's terminal outcome. The original request still checks cancellation before sending. After
sending begins, a lost, unreadable, correlation-mismatched or oversized mutation reply has
`outcome: "unknown"` and explicit observe/no-replay guidance. A host's `engine_reply_too_large`
fallback is likewise unable to prove that the mutation was not delivered. Connect and preflight
failures keep their existing known error outcome; read-only menu requests keep their existing
transport semantics. Existing workflow wording and behavior stay intact.
For sent menu/system mutations, the successful response variant must also match the request:
matching the correlation ID alone is insufficient. A wrong variant is an unknown handoff even to
the direct public client, and never passes through as a successful unrelated operation.

Embedded cancellation atomically competes with queued worker entry. If the five-second terminal
wait expires first and can retire the still-queued task, the worker can never enter and returns
known `CancelledBeforeDispatch`. If the task entered a mutation, the timeout instead returns
`engine_cancellation_outcome_unknown` with observe/no-replay guidance. Earlier terminal engine
results remain authoritative. The production timeout diagnostic emits only a fixed code/outcome
and correlation metadata; it contains no target, native content or arguments. The cancellation
helper is extracted only to keep the existing `main.rs` inside the authored-file budget.

The combined menu tool advertises destructive/open-world hints because invocation can perform
arbitrary app operations. Errors retain their existing text prefix and stable engine code; the
structured error repeats `ok:false`, the same code/outcome and complete message, including the
observe/no-replay guidance for clients that consume only structured content. Successful listings/actions keep
their existing text-only shape. Lifecycle remains an engine-wire API, not a new MCP tool.

## Native fixture evidence and staging

The `rust-menus` suite now saturates the engine while the real fixture holds an AX revalidation
read. It first proves that the native mutation lock is held, then aborts and requires that lock
to become available within one second while all seven inert peers remain connected and the native
callback is still incomplete. It then waits for callback completion and checks no late invocation.
The lock is the prompt engine-side oracle; an SDK abort alone is not one.

Telemetry uses `BufWriter` and does not promise live file visibility. The trace is read only after
normal host exit flushes it. The suite then pairs the exact phase's start and terminal span by
trace/span IDs and requires `cancelled`, so natural AX timeout cannot count as cancellation merely
because it released the lock. It preserves request/abort/lock timestamps, native before/after state,
the abort result and matched post-run span in `result.json`; privacy checks use that flushed trace.
Failed/forced cleanup leaves an explicit unverified trace marker, never an inference that missing
buffered events prove cancellation failed. The production cancellation and telemetry code are unchanged.

`rust-system-lifecycle` adds a focused transport scenario with twelve subcases. Three real MCP calls
check menu hints and text/structured unknown envelopes after a native menu callback, followed by
a test-side dropped reply, `engine_reply_too_large` fallback or same-ID wrong response kind. Eight calls of the actual public
`EngineSocketClient` cover menu/system mutations with a dropped reply, a reply-limit fallback and
a real reply exceeding a 256-byte receiver limit, and the same-ID wrong response kind. Every fault waits for a complete successful
native response, and the fixture independently reports exactly one menu callback or the requested
window movement. The fallback case changes only the wire response, not product control flow.
Missing-socket probes retain known error outcomes and do not consume lifecycle authority.

The twelfth subcase issues a real deferred quit, observes the fixture's quit-request count, fills
the other seven engine slots and cancels the public client's active request. It requires a prompt
direct unknown reply carrying its trace ID and exactly one native quit request. The buffered
terminal trace is retained as explicitly unverified until post-shutdown inspection, not polled live.
The fixture declines its native deferral on the next main-queue turn after returning
`terminateLater`, because AppKit suspends the normal command Timer while deferral is pending.
There is no fixed sleep. Its persisted pending-request identity, reply count and last-cancelled
request prove one reply to exactly one quit; the command is recorded as `cancel-quit` and the
state is refreshed directly. A later command-file `cancel-quit` must be consumed but must not
reply again. The engine still observes the live app during its quit confirmation wait, leaving
the public client request in flight for cancellation. `rm044-transport.json` retains the automatic
decline and repeated-cancel state; `deferred-quit-commands.json` retains command before/after
receipts. No synthetic product checkpoints or alternate
product build are used; the Rust example is a test-side caller of the ordinary public client.

The menu suite separately arms an eight-second delay in the native fixture's press callback,
strictly after its real command and persisted dispatch receipt. In the opt-in `dispatch-delay`
mode only, the fixture synchronously sends the item's real selector to its real target through
`NSApp.sendAction`, and requires exactly one recorded invocation before publishing `dispatchStarted`.
It never also calls `super` in this mode: AppKit's normal accessibility press can return before
selector delivery and would defer the actual command behind the delay. All other modes retain
the ordinary `super` path. The existing E2E requires exactly one invocation both at the entry
receipt and after callback completion, detecting missing delivery or a later duplicate.
A raw stdio caller sends MCP
cancellation after observing that receipt. rmcp removes an accepted cancellation's pending request
and suppresses its eventual response, so neither SDK abort nor raw stdio can certify that public
terminal envelope. The artifact instead correlates `mcp.rust_menu`'s terminal diagnostic and any
`engine_cancellation_wait_expired` event with request/cancel wall times and the native receipt,
only after the callback settles and the owned server exits cleanly and flushes telemetry. If the
event actually occurs, it must report the fixed unknown code/outcome. macOS may
honor the earlier one-second AX timeout; in that case the suite requires the native unknown outcome
and records `fiveSecondTimeoutObserved:false`, leaving that exact branch explicitly unproven.
The public timeout envelope and atomic queued-task retirement remain source/static verified until
their corresponding runtime boundary is observed. No test waits blindly for the callback delay,
and no product synchronization or fault-injection hook is added.

The embedded case retains its conditional timing limits and never waits for live span visibility.
Failed shutdown leaves its diagnostic evidence unverified. Neither connected cancellation case
uses live trace polling for a prompt-completion verdict.

The central operator must build the example from the exact candidate sources and stage it beside
the normal binaries before VM sync:

```sh
cargo build -p mcu-engine --example rm044_transport_fixture --locked
cp target/debug/examples/rm044_transport_fixture dist/rm044-transport-fixture
```

Use the configured target directory/profile's matching example path if the central build selects
another location. The VM suite signs this test helper with `signForTests` before execution. Both the
TypeScript helper and Rust driver require the VM flag and a live hypervisor read before effects.
Build/compile and configured checks remain central prerequisites. Then run through the shared lock:

```sh
"$HOME/Library/Application Support/macos-computer-use/e2e-lock.sh" \
  bun scripts/vm-e2e.ts run mcu-macos-27 rust-menus rust-system-lifecycle rust-workflows rust-foundation
```

Retain menu `result.json`, lifecycle `summary.json` (`expected:24`), the lifecycle artifact's
`private/rm044-transport.json` (native before/after state, original/altered wire receipts, errors,
and cancellation trace), VM `summary.json` and logs. The direct-client oversized cases exercise
the real receiver bound; the fallback cases emulate the host's wire error after actual delivery.
They do not claim a naturally oversized 32-MiB product response. No VM pass, fixture execution,
host UI or full build is claimed by the implementation lane.
