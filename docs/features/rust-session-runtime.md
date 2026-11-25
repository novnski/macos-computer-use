# Rust gateway sessions

Use `mcu gateway` when a client reconnects between calls. Each `session_open` creates a session with its own signed `mcu-server` child connected to the app-owned engine. Pass the returned `session_id` on subsequent calls. `turn_ended` clears task feedback and captures. `session_close` releases the session.

The gateway locates `mcu-server` beside its own executable. An explicit `MACOS_COMPUTER_USE_RUST_SERVER` must resolve to that same file. The Rust runtime is the default and the only accepted value for `MACOS_COMPUTER_USE_GATEWAY_RUNTIME`. The child receives an absolute engine socket path and the gateway’s session ID for engine ownership. Each session owns its observations, request queue, cancellation and result files.

The local daemon uses a private Unix socket. Configure a separate instance with `MACOS_COMPUTER_USE_GATEWAY_DIR`. Its runtime identity covers the executable paths, file metadata and engine socket path. A mismatch refuses dispatch. Close active sessions before restarting the daemon after an update. `mcu gateway --status` inspects it; `mcu gateway --stop` stops it and closes its sessions.

Run `bun run vm verify --suite gateway-rust` for native gateway integration in the existing macOS 27 guest. Use a separate real-client test when evidence of a particular MCP host’s behavior is required.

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
