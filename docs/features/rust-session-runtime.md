# Rust gateway session backend

This is a coding candidate with guest verification pending, not a production-default switch.
The existing Rust gateway now supports two explicit session runtimes:

| Configuration | Session child | Engine |
| --- | --- | --- |
| `MACOS_COMPUTER_USE_GATEWAY_RUNTIME=legacy` (current default) | Node + `server.js` | Existing worker |
| `MACOS_COMPUTER_USE_GATEWAY_RUNTIME=rust` | `mcu-server` | Running app-owned Rust engine |

Rust mode requires `MACOS_COMPUTER_USE_ENGINE_SOCKET` as an absolute path. It resolves the
sibling `mcu-server`, or `MACOS_COMPUTER_USE_RUST_SERVER` when explicitly supplied. A missing
binary/socket configuration refuses; there is no legacy fallback and no Node requirement.
The gateway sets connected mode on the child and passes its generated session ID as both
engine ownership and task identity. Catalog discovery uses its own short-lived session.
Sessions keep independent JavaScript contexts, queues, cancellation and idle cleanup.

The default Rust-backend state directory is `build/gateway-rust`; the legacy backend keeps
`build/gateway`. An explicitly selected gateway directory retains its existing private-owner
and Unix-socket path checks. Runtime identity includes backend, executable paths and build
metadata (device/inode/length/modification time), plus the Rust engine socket path. This is
a configuration/build identity check, not a security credential or artifact attestation.

Startup checks the running daemon's identity, and every catalog/session request carries that
identity. A backend/build/socket mismatch refuses before dispatch, including when a persistent
proxy encounters a replaced daemon. New session creation also rechecks the runtime files.
Existing sessions are never killed or silently migrated. Use another private directory, or
explicitly stop the old daemon before switching. Status/stop remain diagnostic/control paths.

`--status` distinguishes the gateway implementation (`runtime:"rust"`) from its child runtime
(`sessionRuntime:"rust"` or `"legacy"`) and reports `runtimeIdentity`. The candidate catalog
still publishes migration tool names such as `mcu_rust_js`; full production API publication
remains RM-080. The new backend preserves image content, request correlation and the embedded
JavaScript deadline instead of imposing the legacy native-tool timeout on long JS cells.

The `rust-js-app` VM suite includes fresh-proxy reconnects, two isolated persistent Rust
sessions, child executable readback, closing one session while the other continues, and
backend mismatch refusal with sessions preserved. Its Node and legacy-server paths are
deliberately nonexistent. The suite also checks that the Rust daemon records no compatibility
fallback. These scenarios are written but not yet run for the current candidate.

## A connected server whose engine exits

Coordinator decision (2026-11-08): a connected `mcu mcp` server stops after its engine dies and
never re-registers. Failure modes, written before the implementation:

1. The engine owner dies and a new engine starts at the same socket path. The server keeps sending
   this session's calls to it: a silent migration that skips a fresh start's identity checks.
2. An idle server exits at once, so the client's next call sees a closed connection instead of
   `engine_transport_failed` (the agent-desk crash recovery expects that code).
3. The server keeps answering errors forever and the client never restarts it.
4. A call in flight when the engine dies is reported as success or replayed.
5. Exit cleanup sends this session's disconnect to whatever engine now answers at the path.
6. A reused PID passes for the old owner.
7. Loss detection depends on one signal; if it fails, the new engine is used.

Startup reads the engine owner (PID and start time) from engine health and binds every clone of
the engine client to it. Each connection checks the engine socket's peer PID against that owner
(`LOCAL_PEERPID`); a different peer marks the session lost, and a lost session sends nothing more.
A kqueue `NOTE_EXIT` watch on the owner marks it lost as soon as it exits, and a call that fails on its own socket checks the owner directly (gone or zombie), so even a call in flight at the moment of death reports the loss. Every later call is
answered `engine_transport_failed` with nothing sent; calls in flight end with their own transport
failure and are never replayed. Once such a reply is written and no other request is in flight,
the session ends, skips the disconnect, and the server exits so the client starts a verified new
session. Covered by `rust-engine-loss`.
