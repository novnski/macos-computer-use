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

## Implementation

`MenuInvoke` and `SystemAction` now use the same active-socket cancellation watcher as native
workflows. A separate cancel send is best-effort: its connection error cannot replace the original
request's terminal outcome. The original request still checks cancellation before sending. After
sending begins, a lost, unreadable, correlation-mismatched or oversized mutation reply has
`outcome: "unknown"` and explicit observe/no-replay guidance. A host's `engine_reply_too_large`
fallback is likewise unable to prove that the mutation was not delivered. Connect and preflight
failures keep their existing known error outcome; read-only menu requests keep their existing
transport semantics. Existing workflow wording and behavior stay intact.

The combined menu tool advertises destructive/open-world hints because invocation can perform
arbitrary app operations. Errors retain their existing text prefix and stable engine code; the
structured error repeats `ok:false`, the same code/outcome and complete message, including the
observe/no-replay guidance for clients that consume only structured content. Successful listings/actions keep
their existing text-only shape. Lifecycle remains an engine-wire API, not a new MCP tool.

## Native fixture evidence and staging

The `rust-menus` suite now saturates the engine while the real fixture holds an AX revalidation
read. It requires a prompt **engine** cancellation trace before that callback returns, then verifies
no late native invocation. The previous implementation instead loses its separate cancel frame.

`rust-system-lifecycle` adds a focused transport scenario with nine subcases. Two real MCP calls
check menu hints and text/structured unknown envelopes after a native menu callback, followed by
a test-side dropped reply or `engine_reply_too_large` fallback. Six calls of the actual public
`EngineSocketClient` cover menu/system mutations with a dropped reply, a reply-limit fallback and
a real reply exceeding a 256-byte receiver limit. Every fault waits for a complete successful
native response, and the fixture independently reports exactly one menu callback or the requested
window movement. The fallback case changes only the wire response, not product control flow.
Missing-socket probes retain known error outcomes and do not consume lifecycle authority.

The ninth subcase issues a real deferred quit, observes the fixture's quit-request count, fills
the other seven engine slots and cancels the public client's active request. It requires a prompt
unknown reply, the host's post-dispatch unknown terminal trace and exactly one native quit request.
The existing fixture then declines its deferred quit. No synthetic product checkpoints or alternate
product build are used; the Rust example is a test-side caller of the ordinary public client.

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

Retain menu `result.json`, lifecycle `summary.json` (`expected:23`), the lifecycle artifact's
`private/rm044-transport.json` (native before/after state, original/altered wire receipts, errors,
and cancellation trace), VM `summary.json` and logs. The direct-client oversized cases exercise
the real receiver bound; the fallback cases emulate the host's wire error after actual delivery.
They do not claim a naturally oversized 32-MiB product response. No VM pass, fixture execution,
host UI or full build is claimed by the implementation lane.
