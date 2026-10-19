# Phase 1 foundation, GPUI and native-read evidence (2026-10-19)

This evidence is governed by the [Rust migration contract](../RUST-MIGRATION.md). Mutation and
policy checkpoints continue in [Phase 1 guarded native mutations](phase-1-mutations.md).

Baseline on `main` `319561f`:

- clean `bun run build`: 126.19 s;
- native Swift worker: 6.0 MiB;
- TypeScript server and gateway bundles: 424 KiB and 50 KiB, excluding Node and dependencies.

## Foundation checkpoint:

- `mcu-protocol`, `mcu-telemetry`, `mcu-server` and `mcu-gateway` compile with formatting and
  Clippy warnings denied;
- `mcu-server` is a guarded conformance probe, not a production entrypoint;
- `mcu-gateway` owns the real session plane in Rust and uses the official Rust MCP SDK, but still
  launches one legacy TypeScript server per session. Every such launch is a traced
  `compatibility_fallback`; this boundary is not counted as a completed server migration;
- cold dual-stack `bun run build`: 172.88 s, including a 47.56 s first optimized Rust dependency
  build. A no-change Rust dev build is 0.08 s. The temporary cold-build regression remains until
  the Swift/TypeScript artifacts leave the default build;
- release binaries: `mcu-server` 2.1 MiB, `mcu-gateway` 3.3 MiB (arm64);
- VM `rust-foundation`: PASS, artifact
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-19T14-08-57-973Z/summary.json`;
- VM `gateway-rust`: PASS, 46 records in 63 s, artifact
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-19T14-26-29-702Z/summary.json`.

The gateway suite covers concurrent startup, private directory/socket modes, isolated persistent
sessions, per-session serialization, queued cancellation without later mutation, active-call
cancellation, reset, native waits beyond the old default timeout with progress relay, close, session
limit, child crash, daemon restart and idle expiry. Its artifact is the deletion gate for the
TypeScript gateway, not yet authorization to delete it: the production CLI/installers still select
`gateway.js` until packaging and direct-client compatibility are migrated.

## Native-read/GPUI checkpoint:

- `mcu-engine` adds a typed service boundary and passive Rust implementations of Accessibility
  trust, Screen Recording preflight, macOS version, frontmost app and sorted running-app discovery;
- `mcu-app` uses published `gpui 0.2.2` with `font-kit` and `runtime_shaders`. It does not import or
  link LUNA. Without `font-kit`, GPUI deliberately installed `NoopTextSystem`: visual inspection
  caught a correctly laid-out but textless window, so the E2E now requires OCR-visible title and
  permission text from an actual VM screenshot;
- the migration preview is guarded by `MACOS_COMPUTER_USE_RUST_APP_PREVIEW=1`; the production worker
  and installer do not select it;
- stripped release `mcu-app`: 3.9 MiB arm64. The initial GPUI release graph took 71.07 s to build;
  a subsequent app/engine release edit took 13–14 s. GPUI brings a large compile graph (522 unique
  normal dependency-tree lines), which remains a build-weight gate even though the shipped binary
  is small;
- VM `rust-app`: PASS in 13 s, artifact
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-19T14-54-31-495Z/summary.json` and visual evidence
  under its `artifacts/rust-app-1792421676624/` directory. It verified both grants as allowed, 24
  discovered apps, Terminal as frontmost, no permission prompt/input dispatch, GPUI start/stop
  trace events, clean fixture-timer exit and OCR-visible content.

This checkpoint proves the GPUI lifecycle and the passive native-read seam. It does not prove
Accessibility tree parity, capture pixels, input, consent, settings persistence or production bundle
identity; those remain deletion gates for the Swift worker.

## Accessibility-tree checkpoint:

- `mcu-engine` resolves an exact frontmost app, pid, bundle identifier or localized name and performs
  a passive bounded AX traversal across every app window with a 2.5 s messaging timeout, shared node
  cap and per-root depth cap; an app without AX windows falls back to focused/main/application state;
- the current content policy reads role/subrole/title/description/identifier, enabled/focused state,
  static-label text and bounded scalar values. Secure values are redacted without being read;
- the guarded `mcu_rust_observe` probe tool is not a production catalog replacement;
- VM `rust-observe`: PASS in 8 s against the existing 1,100-row native Protocol Fixture. The Rust
  path returned exactly 80 nodes in 48.9 ms, reported truncation, preserved Terminal focus and
  included the real window title plus row labels. Evidence:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-19T15-10-26-628Z/artifacts/rust-observe-1792422633149/`;
- VM `rust-foundation` with both migration tools: PASS, artifact
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-19T15-11-27-738Z/summary.json`.
- AX position/size values are decoded only after checking their Core Foundation type and rejecting
  non-finite or negative geometry. VM `rust-observe` re-passed with a 520×452 window frame and
  positive static-text geometry:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-19T15-16-45-293Z/summary.json`.

This is not yet parity with `macos_observe`: parent links, settable state, adaptive timeout
strike/retry handling, blockers, production screenshots, settled effect reads, stable cross-action
element IDs and compact formatting remain on the Swift/TypeScript path.

## Value-privacy checkpoint:

- Rust observation now returns bounded scalar AX values: strings are capped at 4,000 characters,
  finite numbers and booleans use their scalar representation, and non-scalar native objects are
  omitted rather than debug-stringified;
- subrole is read before value or children. An `AXSecureTextField` is treated as a leaf, its AXValue
  is never requested, and the only returned value is `[REDACTED]`; this rule also applies to paired
  action observations and effect comparison;
- SSD VM `rust-values`: PASS in 9 s against the existing Native Actions Fixture. A normal text field
  returned `Keep this text`; the populated secure field returned role `AXTextField`, subrole
  `AXSecureTextField`, `secure: true`, zero children and `[REDACTED]`. The fixture remained
  backgrounded and unchanged, and a direct scan confirmed the saved evidence contains no secret.
  Evidence:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-19T16-08-45-315Z/artifacts/rust-values-1792426135596/`;
- the exact value-enabled binary also passed `rust-foundation`, `rust-observe` and `rust-press` in the
  SSD VM:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-19T16-09-35-212Z/summary.json`.

## Window-capture checkpoint:

- the Rust engine maps the focused AX window to the nearest on-screen, layer-zero CoreGraphics
  window owned by the same pid, captures only that window and converts the 8-bit BGRA buffer to PNG
  in Rust;
- `mcu_rust_screenshot` returns normal MCP image content plus safe dimensions/timing metadata. Raw
  pixels are never copied into structured telemetry; only pixel and encoded-byte counts are logged;
- VM `rust-foundation` and `rust-observe`: PASS. The latter produced a 1044×908 Retina PNG (181 KiB)
  in 277 ms, preserved Terminal focus, and Vision OCR read the real fixture rows from the captured
  pixels. Evidence and image:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-19T15-25-03-461Z/artifacts/rust-observe-1792423513124/`.

This uses the public Quartz window-capture API as a migration proof, not yet as the production
replacement. ScreenCaptureKit parity, first-capture confirmation handling, protected-window
redaction, multi-display scale/rotation and privacy exclusions remain deletion gates for the Swift
capture implementation.

## App-owned engine transport checkpoint:

- `EngineService` is now the common typed boundary for both embedded and remote engines. A bounded
  JSONL envelope carries a UUID correlation id, `TraceContext` and `EngineRequest`; replies carry
  the matching id plus `EngineResponse` or a stable code/message/outcome. The MCP layer therefore
  preserves refusal versus unknown outcomes across the process boundary;
- migration-host mode in the real `mcu-app` binary owns one `LocalEngine` and a private Unix socket.
  Its directory and socket must be owner-only (0700/0600), paths are length-bounded, an existing
  entry is replaced only when it is an owner-owned socket, connections are capped at eight, and
  shutdown removes only the exact device/inode the host created;
- input and output frames share a fixed bound. Malformed and oversized frames fail closed. The
  first VM run exposed that accepted sockets inherited nonblocking mode from the polling listener,
  so fragmented writes could become `EAGAIN`; every accepted stream now returns to blocking mode on
  its dedicated bounded request thread before reading;
- `mcu-server` selects `EngineSocketClient` only when the migration socket is explicitly present.
  Otherwise all existing probes keep their embedded engine. A connected server owns no local
  observation or intervention store and emits only MCP spans; engine spans and native work stay in
  the app process with the same trace id;
- SSD VM `rust-engine-ipc`: PASS in 7 s. One app host served two independent MCP server processes.
  Server B's observation retired server A's token, A received a remote `stale_observation`, and B
  dispatched exactly one background AXPress. The artifact also proves malformed/oversized refusal,
  socket permissions, cross-process trace correlation, no engine spans in either server trace and
  clean socket removal. Evidence:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-19T19-37-29-578Z/summary.json`;
- the exact binary passed all 15 Rust VM suites in one matrix, covering the embedded backend and
  the app-owned socket backend together. Evidence:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-19T19-38-47-522Z/summary.json`. After tightening
  request-thread slot accounting, the final build re-passed `rust-foundation` and
  `rust-engine-ipc`:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-19T19-45-49-346Z/summary.json`.

The host is deliberately headless in this checkpoint. Running it for the full GPUI app lifecycle,
then propagating cancellation/disconnect/shutdown, remain `RM-015B` and `RM-015C`.

## Headed app-engine lifecycle checkpoint:

- headed preview mode now starts the same `EngineSocketHost` before `Application::run` opens its
  window. The host owns a clone of the exact `LocalEngine` used for the preview snapshot and runs
  all socket work on its own bounded threads, never GPUI's executor;
- the first headed VM run proved GPUI's `cx.quit()` path does not unwind the outer Rust stack before
  process exit: the app exited 0 but left its socket pathname. Host ownership now sits in a shared
  single-take slot and `on_app_quit` drops it before the asynchronous `gpui_stop` flush. A fallback
  take after `Application::run` covers platforms that do unwind normally;
- SSD VM `rust-app`: PASS in 13 s. While the rendered preview remained on screen, an independent
  MCP server observed the pre-preview frontmost app through the socket. The desktop screenshot was
  valid PNG, Vision read the Rust title and Accessibility card, the app trace contained the
  correlated engine span, the server trace contained no engine span, and normal timer quit emitted
  both stop events and removed the socket. Evidence:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-19T19-55-28-153Z/summary.json`;
- the final build passed `rust-foundation`, headed `rust-app` and headless `rust-engine-ipc`
  together. Evidence:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-19T19-56-48-128Z/summary.json`.

Deadline/cancellation/disconnect propagation remains `RM-015C`; headed lifecycle and ownership no
longer block it.

## Engine deadline and host-shutdown checkpoint:

- every typed engine call now carries a relative request budget. The app converts it once to a
  monotonic `RequestControl`; the embedded backend uses the same controlled handler with an
  unbounded default. Connected servers may tighten the budget but never extend it beyond their
  configured maximum;
- mutations check control state immediately before the atomic observation consume. Held physical
  input also checks every 10 ms. Expiry/cancellation before consume is `timeout`/`cancelled` with no
  dispatch; after dispatch it is `unknown`, the observation stays retired, held input is released
  and the reply says not to replay;
- the app host registers active controls by correlation UUID. Teardown stops accept, repeatedly
  cancels even controls that registered during the shutdown race, waits up to five seconds for the
  bounded request threads to clean up, and only then removes the exact socket inode;
- SSD VM `rust-engine-deadline`: PASS in 8 s against the native key fixture. A 500 ms wire deadline
  interrupted a five-second Shift+Space hold, returned `request_timeout` in under two seconds and
  delivered Space-up before the reply; replay was stale. A second ten-second-budget hold was then
  cancelled by app-host stop, returned `cancelled_after_dispatch`, delivered Space-up before the app
  exited, and left no socket. Both engine spans were `unknown`. Evidence:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-19T20-06-20-409Z/summary.json`;
- the exact binary passed all 16 Rust VM suites. Evidence:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-19T20-07-42-395Z/summary.json`.

MCP request cancellation and disconnect still need an explicit correlated cancel frame
(`RM-015C2`); production removal of embedded fallback remains `RM-015C3`.

## MCP-to-engine cancellation checkpoint:

- the engine wire is now an explicitly tagged call-or-cancel protocol. A running call keeps its UUID
  registered with the app-owned `RequestControl`; a separate connection can cancel it. A cancel
  that races ahead of registration enters a bounded 256-id set and is consumed when the call
  arrives, so queue timing cannot turn cancellation into dispatch;
- the physical-key MCP handler is asynchronous and extracts the SDK request cancellation token.
  Engine work remains on a blocking thread. On cancellation the server sends the cancel frame and
  continues waiting up to five seconds for the app's terminal reply, preserving whether dispatch
  happened instead of treating client disconnect as proof of no outcome;
- local probe mode uses the same helper with an in-process `RequestControl`; remote mode exposes no
  duplicate engine. UUID, budget, trace and terminal outcome remain correlated across both paths;
- SSD VM `rust-engine-deadline`: PASS in 8 s. In addition to the deadline and host-stop cases, an
  MCP `AbortController` cancelled a real five-second Shift+Space hold. The caller rejected promptly,
  the app recorded `unknown`, Space-up reached the fixture, the consumed token was stale, and the
  same server/app accepted a fresh observation before the next hold. Evidence:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-19T20-18-55-083Z/summary.json`;
- the exact binary passed all 16 Rust VM suites. Evidence:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-19T20-20-09-440Z/summary.json`.

The remaining `RM-015C2B` applies this helper to the rest of the remote catalog and verifies server
disconnect; `RM-015C3` then removes production embedded fallback.

## Full catalog cancellation and disconnect checkpoint:

- every engine-backed MCP tool now runs through the shared asynchronous helper and receives both
  its SDK request cancellation token and the server-lifetime token. Engine work stays on blocking
  threads; cancellation sends a correlated app frame and awaits the terminal reply;
- bounded AX observation checks `RequestControl` at every visited element, including immediately
  after synchronous native attribute calls return. Safe read cancellation therefore ends as
  `cancelled`, while already consumed/uncertain mutations retain `unknown` and no-replay wording;
- graceful stdio hangup is detected by a non-consuming `poll(POLLHUP)` watcher that never reads MCP
  bytes. Independently, each app-engine call socket has its own non-consuming HUP monitor, so killing
  the MCP server process cancels app work even though no server remains to send a cancel frame;
- SSD VM `rust-engine-read-cancel`: PASS in 9 s against a native fixture whose Accessibility
  children call blocks for 750 ms. AbortController and actual MCP server process termination each
  produced an app `engine.observe` span with outcome `cancelled` under two seconds; fresh clients
  immediately observed the same app, and host shutdown left no socket. Evidence:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-19T20-46-23-250Z/summary.json`;
- held-input deadline/cancel/disconnect/shutdown re-passed with real key-up evidence:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-19T20-48-56-410Z/summary.json`;
- all 17 Rust VM suites passed together. A first aggregate exposed a fixture race that counted
  recovery key-down before key-up; the tightened fixture re-passed and the final aggregate is:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-19T20-55-21-841Z/summary.json`;
- after mechanically splitting transport framing to keep authored files below 20 KB, the final
  build re-passed foundation and both cancellation suites:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-19T21-02-42-505Z/summary.json`.

Cancellation/disconnect propagation is complete for the migration catalog. Production enforcement
of the app-owned engine remains `RM-015C3`.

## Connected-server enforcement checkpoint:

- `mcu-server` now requires exactly one explicit mode. `migration_probe` may embed `LocalEngine` for
  isolated VM parity suites. `connected` requires `MACOS_COMPUTER_USE_ENGINE_SOCKET`, constructs
  only `EngineSocketClient`, and successfully calls the app's snapshot before it begins serving MCP;
- missing mode, connected mode without a socket, and ambiguous connected-plus-migration mode all
  exit 78 before MCP startup. A configured but unreachable socket also fails closed during the
  pre-serve snapshot. Connected server traces contain MCP spans only; engine state and spans stay in
  the app process;
- SSD VM `rust-engine-ipc`: PASS in connected mode, including all three fail-closed startup cases
  and two independent servers sharing one app-owned store. Evidence:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-19T21-09-41-580Z/summary.json`;
- the exact binary passed all 17 Rust VM suites across embedded migration and connected modes.
  Evidence:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-19T21-11-01-418Z/summary.json`.

`RM-015` is complete: typed transport, headed lifecycle, deadlines, explicit cancellation,
disconnect cleanup and connected-mode enforcement all have native-fixture evidence. Production tool
catalog and installer cutover remain separate tasks.
