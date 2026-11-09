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

## Connected MCP engine loss

The connected stdio server used by `mcu mcp` binds its session to the app-owned engine's
Health PID, process start time and instance ID before registration. Its receiver must advertise
support for owner binding. A forwarding socket may belong to a relay. The engine checks the
bound identity on each call and cancellation before it admits work or changes cancellation
state. Bound frames use a structured value in a required wire field, so older engines refuse
them before dispatch. Unbound callers still send and receive the original wire envelopes.

If the owner exits, a pending engine call can report an unknown outcome once delivery began.
An idle server can report `engine_transport_failed` on the next engine call. A receiver that
finds a different owner refuses before dispatch. The MCP server drains expected replies before
closing its service. The old session cannot register or disconnect on a replacement engine.
Start a fresh client session and observe before deciding how to proceed after an unknown outcome.

The guest-only `rust-engine-loss` suite records process and native-fixture evidence for a
verified in-flight call during an owner crash, an idle call after same-path replacement, and
a transparent relay switching between live owners. It also checks that a host without the
binding advertisement is refused before registration. The publication and native batch fault
proxies continue forwarding the engine wire frames.
