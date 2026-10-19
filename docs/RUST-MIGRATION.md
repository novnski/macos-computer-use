# Rust migration: one runtime, observable by default

This document is the contract for replacing the shipped TypeScript and Swift runtime with Rust.
It is deliberately written before the implementation. The benchmark harness stays unchanged until
the product runtime reaches parity, so every comparison uses the same tasks, model prompts and
graders.

## Why this is a rewrite, not a translation

The current product has three runtime boundaries:

1. a TypeScript MCP server, persistent JavaScript evaluator and browser controller;
2. a TypeScript gateway that owns one server process per Executor session; and
3. a Swift menu-bar app and automation worker reached through newline-delimited JSON on a Unix
   socket.

On `main` at `319561f`, those boundaries contain about 24,200 lines of TypeScript and 25,700 lines
of Swift. A clean native build on the development machine takes 126 seconds because `swiftc -O`
compiles the complete worker in one invocation. Failures are split between stderr, optional result
timings and benchmark artifacts, without one correlation ID that follows an episode through the
gateway, server and worker.

The rewrite must remove process and language boundaries where they do not protect permissions or
fault isolation. It must not merely reproduce the same layout in Rust.

## Target architecture

The distributable product is a Cargo workspace and ships no Node, Bun or Swift runtime. Its desktop
shape follows the useful boundary in LUNA without depending on LUNA at build time or runtime:

- `mcu-app`: the signed GPUI menu-bar application, settings/setup UI and lifecycle owner;
- `mcu-engine`: macOS Accessibility, input, capture, OCR, consent and workflow execution;
- `mcu-server`: the direct stdio MCP server, built on the official Rust MCP SDK;
- `mcu-gateway`: the short-lived stdio proxy and persistent per-session broker;
- `mcu-js`: the persistent JavaScript environment and `cua` bindings;
- `mcu-browser`: Chromium native messaging, CDP and Playwright-compatible operations;
- `mcu-cli`: doctor, installers and direct worker commands;
- `mcu-protocol`: bounded IPC types, errors, cancellation and deadlines shared by every process;
- `mcu-telemetry`: local-only structured traces, metrics and diagnostic summaries.

`mcu-app` embeds `mcu-engine` in the normal product so UI and automation share one signed privacy
identity and one process. The server uses the same typed engine service over the private Unix socket;
tests may substitute an in-memory transport without changing handlers. This is the same useful
connect-or-embed separation that keeps LUNA's GPUI shell independent from its engine, adapted for
the worker's macOS permission requirements. The scripts helper remains a separate least-privilege executable because it must not
inherit Accessibility, Screen Recording or the worker's automation grants. A minimal Objective-C
exception boundary is allowed only where a public macOS C/Objective-C API can throw an
`NSException` that Rust cannot catch. It must contain no product behavior.

During migration, Rust binaries can call the legacy implementation behind an explicit compatibility
boundary. A compatibility path is never counted as migrated, never becomes the default without its
matching E2E suite, and emits a `compatibility_fallback` trace event.

GPUI and its macOS platform crates are pinned and vendored in this repository with their exact
provenance and license set. The build must never refer to LUNA's checkout, target directory, sockets,
data, credentials or patched packages. `gpui_tokio` is the only UI/runtime bridge: Tokio networking
and process work runs on Tokio, while GPUI entity updates, timers and waits remain on GPUI's executor.
No code may call a Tokio timer from a GPUI-only task; native launch verification is required because
this class of mistake can compile successfully and panic only at startup.

## Failure modes to solve before implementation

### Behavior and safety

- A translated action dispatches input twice after a timeout or disconnect.
- Cancellation drops the client response but leaves a queued mutation runnable.
- A panic crosses FFI, corrupts worker state or leaves a held key/mouse button down.
- Rust changes observation consumption, consent, foreground leases, protected-dialog handling or
  uncertain-outcome wording.
- A new server publishes a different schema, annotations, image shape or client-specific result.
- The new JavaScript engine changes persistent bindings, top-level redeclaration, async behavior or
  exception text.
- Signing, bundle identifiers or helper placement change and invalidate macOS privacy grants.
- A macOS framework call is made from the wrong thread or outlives its Objective-C object.
- A GPUI task calls a Tokio timer or reactor API without a Tokio runtime and panics after launch.
- An engine callback mutates a GPUI entity directly instead of crossing the UI executor boundary.
- Browser migration activates windows, loses ownership, leaks profiles or logs page contents.

### Performance and resource use

- A Rust binary starts faster but keeps more idle processes or resident memory overall.
- GPUI's display link, animations or presence timers keep submitting frames while the app is idle.
- Metal/IOSurface physical footprint is misreported as ordinary Rust heap growth.
- The gateway serializes unrelated sessions, holds locks across awaits or performs unbounded copies.
- Images and accessibility trees are repeatedly encoded, decoded or cloned between layers.
- Structured logging blocks an action, allocates without bounds or dominates short tool calls.
- Cargo release builds become the new iteration bottleneck through unnecessary workspace rebuilds.
- A compatibility subprocess hides the real startup and memory cost in benchmarks.

### Diagnostics and privacy

- A trace ends at a process boundary, so the original failing operation cannot be reconstructed.
- Events are missing after crashes because buffers were never flushed.
- Logs contain typed text, clipboard values, screenshots, accessibility values, URLs, tokens or MCP
  arguments/results.
- Log rotation fails and fills the disk.
- Clock jumps make durations or event ordering misleading.
- High-volume progress or accessibility events hide the first causal error.
- A benchmark result cannot distinguish product failure, model failure, runner failure and lab
  infrastructure failure.

### Migration and rollback

- Old and new implementations silently diverge while both report success.
- A partial build packages mismatched Rust and legacy components.
- The new worker cannot reuse the installed app's permissions.
- A rollback replays an uncertain action or starts two workers on the same socket.
- Removing a legacy file also removes a contract that has no Rust owner or E2E coverage.

## Observability contract

Every externally initiated operation receives a `trace_id`; every process hop adds a `span_id` and
preserves the parent. Benchmark runs also carry `run_id`, `suite`, `task_id` and `episode_id` when
provided by the runner. A tool span records:

- monotonic start and duration;
- component and operation name;
- queue, transport, handler and native phase durations;
- success, refusal, cancellation, timeout, crash or unknown outcome;
- stable error code and the process/build identity;
- safe counts and sizes, never raw content.

Events are newline-delimited JSON written to stderr and, when enabled, a bounded local file. The
file writer is asynchronous and loss-aware: it records the number of dropped events instead of
blocking computer use. Logs are local-only, have no network exporter, use owner-only permissions,
rotate at a fixed size and retain a fixed number of files.

One long-lived process owns each canonical log. A second writer never rotates or truncates a live
writer's file; short-lived gateway proxies report through stderr and the persistent gateway daemon's
correlated span instead of racing to append to one path. Panic location and backtrace are mirrored
to the process log because Finder-launched UI processes have no useful terminal.

The default field policy is metadata-only. Arguments, results, user text, clipboard contents,
accessibility values, screenshots, file contents, URLs and credentials are forbidden. New fields
must be explicitly classified before they can be emitted.

An abnormal exit leaves a small crash-safe terminal record when possible. `mcu doctor --diagnostics`
produces a manifest that points to the relevant trace files and summarizes failures without copying
sensitive payloads.

## Performance gates

The first checked-in baseline is the existing build and runtime measured on the same VM image as a
candidate. Targets are gates, not aspirations:

- incremental product build after one crate edit: under 10 seconds;
- direct MCP process ready for initialization: p95 under 50 ms;
- warm gateway proxy overhead excluding the called tool: p95 under 2 ms;
- no more than one persistent product process for a direct session;
- no Node or Bun process in a fully migrated episode;
- bounded telemetry overhead: p95 under 0.25 ms per emitted event and no action-path disk I/O;
- headed idle CPU and wakeups are flat with no requested work, and the GPUI display link parks;
- macOS memory evidence reports physical footprint plus allocator and graphics attribution, not RSS
  alone;
- no regression in schema/token budgets or the existing native-fixture E2E suites.

Clean release builds are recorded but do not replace incremental latency as the iteration-speed
gate. Benchmark task duration is reported as setup, model, tool queue, server, worker, settle,
grader and teardown time so a score change cannot hide a runtime slowdown.

## Migration order and deletion gates

1. **Foundation:** Cargo workspace, shared protocol, local telemetry, build metadata and a Rust MCP
   conformance executable.
2. **Session plane:** replace the gateway and direct MCP transport while forwarding to legacy
   handlers behind an explicit compatibility boundary.
3. **Native read path:** permissions, app discovery, Accessibility observation and capture.
4. **Native mutation path:** consent, observation tokens, input, waits, batch and workflows.
5. **JavaScript and browser:** persistent evaluator, `cua`, native messaging and CDP.
6. **Application and CLI:** GPUI setup/settings/menu UI, doctor, installers and packaging. Verify the
   signed native binary actually launches; compilation is not runtime proof.
7. **Retirement:** remove TypeScript/Swift runtime code only after contract, native-fixture, protocol,
   gateway, distribution and performance suites pass against the Rust default.
8. **Benchmark runner:** after the product is Rust-only, simplify the runner and use the new trace
   taxonomy to shorten failure triage and smoke rounds.

For every migrated capability, the handover must name the owning Rust crate, the legacy files it
replaces, its E2E suite and artifact, and before/after latency and memory evidence. A file is not
deleted because equivalent-looking Rust exists; it is deleted when its observable contract is
covered and the Rust path is the tested default.

## Phase 1 evidence (2026-10-19)

Baseline on `main` `319561f`:

- clean `bun run build`: 126.19 s;
- native Swift worker: 6.0 MiB;
- TypeScript server and gateway bundles: 424 KiB and 50 KiB, excluding Node and dependencies.

Foundation checkpoint:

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

Native-read/GPUI checkpoint:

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

Accessibility-tree checkpoint:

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

Value-privacy checkpoint:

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

Window-capture checkpoint:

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

Guarded-mutation checkpoint:

- every Rust observation now carries a random one-use UUID. Active state is bounded to 64 entries,
  retired IDs to 256, defaults to a monotonic 60-second lifetime and replaces an older observation
  of the same process;
- the store retains metadata, not AX object references. `mcu_rust_press` resolves the current app and
  tree again, then requires the observed PID/bundle/name plus the element's role, subrole,
  identifier, title, description, secure status and frame to still match. A control without an AX
  identifier must have a title or description plus a frame. Enabled state and current action support
  are also rechecked;
- no store mutex is held across Accessibility I/O. Validation finishes first, then a short atomic
  consume immediately precedes dispatch, so concurrent calls cannot both send. A pre-dispatch
  refusal leaves authority usable; a dispatch or uncertain AX result consumes it and must not be
  replayed;
- after a successful press, the engine performs a new bounded read by PID and returns its UUID,
  expiry, elements and truncation at the action result's top level. A metadata diff classifies the
  immediate effect as changed or unchanged. If that paired read fails, the already-dispatched action
  remains a success with `requiresObservation: true` and a stable `postReadError`; it never restores
  or replays the consumed authority. Settling, intervention detection, consent, AX actions beyond
  press/increment/decrement and physical input remain on the Swift path;
- SSD VM `rust-press`: PASS in 9 s against the existing Batch Fixture. One AXPress completed in
  120.8 ms, returned a changed successor observing `Count: 1`, and kept the fixture backgrounded.
  That successor authorized a second press observing `Count: 2`; replay and expiry sent nothing. A
  same-token two-request race then dispatched exactly one press to `Count: 3` and refused its loser.
  The structured trace distinguishes the three authorized dispatches from four typed refusals.
  Evidence:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-19T16-01-42-483Z/artifacts/rust-press-1792425709343/`;
- the catalog/read regression pair also passed: `rust-foundation` in under 1 s and `rust-observe` in
  10 s, with evidence at
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-19T16-02-36-425Z/summary.json`.

Allowlisted AX-action checkpoint:

- press, increment and decrement use one shared Rust dispatcher for target revalidation, atomic
  observation consumption, uncertain outcome handling, paired reads and effect classification. The
  MCP schema exposes only `increment` and `decrement` in `mcu_rust_ax_action`; arbitrary native
  action names, menu actions, focus changes and pointer routes remain unreachable;
- SSD VM `rust-actions`: PASS against the Batch Fixture's custom output-volume slider. AXIncrement
  completed in 20.5 ms and its changed successor observed `0.8125`; replay of the used token was
  refused; AXDecrement completed in 22.0 ms and its successor observed `0.75`. The fixture recorded
  exactly those two events and stayed backgrounded. Evidence:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-19T16-19-25-505Z/artifacts/rust-actions-1792426798735/`;
- the same final binary passed the complete current Rust VM matrix (`rust-foundation`,
  `rust-observe`, `rust-press`, `rust-values`, `rust-actions`) in 32 s total:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-19T16-19-25-505Z/summary.json`.

Observed set-value checkpoint:

- `mcu_rust_set_value` accepts at most 100,000 Unicode characters and only a revalidated, settable
  `AXTextField` or `AXTextArea`. The replacement is never a telemetry field. Secure and unsupported
  controls refuse before the one-use observation is consumed;
- SSD VM `rust-set-value`: PASS against the existing Native Actions Fixture. A populated secure
  field refused without dispatch, after which the same observation set an identifier-less plain
  field (identified by description plus frame) to `Rust value Ω🙂` in 22.1 ms. Its changed successor
  observed the new value; replay was refused; the fixture remained backgrounded and its secure value
  unchanged. Direct trace scans found neither attempted value. Evidence:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-19T16-32-54-907Z/artifacts/rust-set-value-1792427601128/`;
- after tightening empty-string identity handling, the exact final binary passed the catalog, press,
  value-action and set-value suites together:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-19T16-32-54-907Z/summary.json`.

Multi-window successor checkpoint:

- passive observation and mutation revalidation now walk the same complete AX window list in one
  shared node budget. Mutation validation stops as soon as the requested element is revalidated,
  avoiding a full-tree reread when the target is early;
- SSD VM `rust-press` opened the Batch Fixture's second panel without activation. The action's
  successor contained both window roots and the new `Close panel` control; that returned token
  pressed the control in the other window, and the following successor no longer contained the
  panel. Opening took 111.1 ms and cross-window closing 32.3 ms; the fixture stayed backgrounded.
  Evidence:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-19T16-38-48-342Z/artifacts/rust-press-1792427935092/`;
- the exact multi-window binary also passed `rust-foundation`, `rust-observe`, `rust-values`,
  `rust-actions` and `rust-set-value`:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-19T16-39-36-223Z/summary.json`.

Action/selection metadata checkpoint:

- observed controls now include up to 32 AX action names capped at 128 characters each. The engine
  requests names only for roles that can act, avoiding pointless native calls on windows, groups and
  static labels;
- non-secure text fields, text areas, search fields and combo boxes include a type-checked,
  non-negative selected-text range. Secure fields never receive the range request;
- SSD VM evidence shows `AXIncrement`/`AXDecrement` on the custom slider, `AXPress` on the button,
  a `0:14` selection for the focused plain field and no secure-field selection. Role-gating reduced
  the complex Native Actions observation from 171.3 ms during the first implementation run to
  79.7 ms without losing metadata:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-19T16-51-44-430Z/`;
- the optimized binary also passed the foundation, large-tree observation, multi-window press and
  secure set-value suites:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-19T16-52-38-866Z/summary.json`.

Selected-text mutation checkpoint:

- `mcu_rust_select_text` matches an exact unique substring with optional adjacent prefix/suffix and
  supports text selection plus cursor-before/cursor-after modes. Input bounds match the existing
  contract (100,000 characters of text, 10,000 per context);
- match locations and lengths are converted from Rust UTF-8 strings to Accessibility's UTF-16
  `CFRange`. Missing, ambiguous, secure, unsupported and non-settable targets refuse before token
  consumption; only the final range write is outcome-uncertain;
- SSD VM `rust-select-text`: PASS. After a secure-field refusal, the same token set the safe field to
  `A🙂B🙂C`; selecting `B` returned range `3:1`, while selecting the first emoji returned `1:2`.
  An unqualified emoji match refused as ambiguous without consuming authority, replay was stale,
  the app stayed backgrounded, its secure value stayed unchanged and telemetry contained no field
  text. Evidence:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-19T17-03-55-483Z/artifacts/rust-select-text-1792429486848/`;
- the exact final binary passed all seven current Rust VM suites in 46 s total:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-19T17-03-55-483Z/summary.json`.

Selected-text insertion checkpoint:

- all observed mutations now revalidate the target's scalar value and selected range in addition to
  identity and geometry, so a user's intervening edit or caret move refuses before dispatch;
- `mcu_rust_insert_text` writes non-empty text (up to 100,000 characters) through
  `AXSelectedText`, replacing the observed selection or inserting at its caret. Secure, unsupported
  and non-settable controls refuse without consuming authority, and text never enters telemetry;
- SSD VM `rust-insert-text`: PASS. A secure refusal left the token usable to put the caret after
  `Keep`; insertion produced `Keep Ω🙂 this text` with UTF-16 cursor `8:0`, and the returned token
  inserted `!` to produce `Keep Ω🙂! this text` with cursor `9:0`. Replay sent nothing, the app
  remained backgrounded and the secure field stayed unchanged. Evidence:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-19T17-12-35-237Z/artifacts/rust-insert-text-1792430013367/`;
- the exact final binary passed all eight current Rust VM suites in 52 s total:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-19T17-12-35-237Z/summary.json`.

Traversal-budget checkpoint:

- passive observation has one monotonic 15-second deadline across every window, with each element's
  messaging timeout capped at 1 second and further reads refused when the deadline is reached;
  mutation revalidation uses the same traversal with a tighter 3-second deadline and stops once the
  target is found;
- Core Foundation element identities are tracked across roots and descendants, so duplicate or
  cyclic accessibility children are visited once rather than consuming the node/depth budget;
- SSD VM `rust-read-budget`: PASS against a native element whose only child is itself. Rust returned
  seven elements with the cycle node exactly once, did not report truncation, completed in 58.3 ms
  and preserved foreground focus. Evidence:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-19T17-21-02-578Z/artifacts/rust-read-budget-1792430470149/`;
- the exact budgeted binary passed all nine current Rust VM suites in 61 s total:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-19T17-21-51-910Z/summary.json`.

Protected-target checkpoint:

- Rust resolution now mirrors the existing protected Apple security, permission, capture-consent,
  alert and Gatekeeper bundle list plus executable-name fallbacks for agents that macOS reports
  without their expected bundle ID. `MACOS_COMPUTER_USE_EXTRA_PROTECTED_BUNDLE_IDS` remains add-only;
- protected processes and the computer-use process itself are excluded from application discovery
  and refused before observation, capture or mutation. Engine spans use the stable
  `protected_target_refused` code; MCP spans remain operation-specific;
- SSD VM `rust-protected-target`: PASS. A harmless fixture bundle deliberately used executable name
  `SecurityAgent`; both observation and capture refused as `system_security`, returned no elements
  or pixels, kept the fixture backgrounded and emitted only refusal metadata. Evidence:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-19T17-34-24-654Z/artifacts/rust-protected-target-1792431334892/`;
- the same binary passed the other nine suites in the combined run except for an immediate fixture
  state-file read after an already-proven insertion; replacing that read with a condition wait made
  `rust-insert-text` pass on rerun. Evidence:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-19T17-34-24-654Z/summary.json` and
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-19T17-36-34-361Z/summary.json`.

Explicit app-blocklist checkpoint:

- Rust reads only `InterfaceSettings.blockedApps` from the worker's Core Foundation preferences
  domain, accepts at most 500 bundle-or-`path:<executable>` keys, caches for one second and exposes no
  write API. Malformed or absent values retain the existing empty-list default; legacy grant/tier
  keys remain ignored;
- an explicit match refuses before AX or capture work with `consent_denied` and engine telemetry code
  `user_blocked_refused`. The migration-only settings-domain override exists solely for isolated VM
  evidence; production defaults to `dev.novnski.macos-computer-use.worker`;
- SSD VM `rust-blocklist`: PASS. A unique domain blocked the live Batch Fixture with no element
  count; after deleting only that test domain, the same server observed the preference refresh and
  returned 29 elements without activating the fixture. Evidence:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-19T17-48-35-529Z/artifacts/rust-blocklist-1792432195923/`;
- all eleven current Rust VM suites passed on the exact binary in 74 s total:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-19T17-48-35-529Z/summary.json`.

Category toggles (`blockPasswordManagers`, `blockFinance`, `blockDeveloperTools`) and browser site
patterns still use the Swift classifier and extension path; they remain gates before the Rust server
can replace the production mutation catalog.
