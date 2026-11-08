# Rust JavaScript migration checkpoint (RM-050)

## Native-app integration candidate (2026-10-31)

The current candidate connects `cua.listApps`, native-only `cua.getState`, `cua.getApp`,
native observation/actions and PNG output to Rust. `getApp` targets an already-running app;
it never launches or activates one implicitly. The resulting object advertises its implemented
methods in `capabilities`: `getAXState`, `getScreenshot`, `press`, `click`, `setValue`,
`selectText`, `insertText`, `typeText`, `pressKey`, `performSecondaryAction`, `getLastResult`,
`hover`, `scroll`, `getMenu`, `invokeMenu`, `getBlockers`, `getWindows`, `setWindowFrame`,
`raiseWindow`, `activate`, `quit`, `drag`, `contextMenu`, `waitFor`, `background` and
`getAXStateAndScreenshot`. Drag endpoints resolve from the current observed refs. The current
wait adapter supports exact element identifiers (appears/disappears, optional expected value),
and refuses other legacy conditions. Combined reads explicitly report `atomic:false`. Window mutations require a preceding `getWindows`;
combined move/resize stops if the move is unconfirmed. Explicit launch through
`cua.computer.launch_app({app:"/absolute/Bundle.app"})` uses the engine launch plan.

`cua.listApps` and `macos_list_apps` ask the engine for projected rows (`application_inventory`
with `rows: {shape: "js" | "public", includeBackground}`), so a reply carries only the rows the
caller returns. The engine projects from its complete inventory, so duplicate-bundle IDs are
unchanged, and hidden background agents' paths no longer cross the engine socket. Rows still
grow with installed apps, but a JS row is a fraction of a raw entry (no paths, pid, policy or
flags). On the macOS 27 VM, with the benchmark apps installed, the raw inventory exceeded the
32 KiB frame that `rust-engine-ipc` deliberately runs with; the frame bound is unchanged. The raw
inventory without `rows` is unchanged for diagnostics probes; `rows` with a probe is refused.
Coordinate/focused clicks, rich paste, automatic launch, force quit, Node APIs and the rest
of the legacy app surface remain unsupported. This is not production `js` parity.

### Browser and operator UI candidate

`cua.getBrowser`, `listBrowsers`, `listTabs`, `getTab` and `createBrowserTab` now use the Rust
browser transport. Browser objects expose session names and tab list/get/new/selected;
tab objects expose navigation, DOM snapshots/find, ref click/fill/type/select/check/scroll,
PNG screenshots, dialogs, logs, close and deliverable/handoff marking. The next slice adds:

- `tab.playwright` CSS/role/text/label/placeholder/test-id locators with strict single-target
  mutations, first/last/nth/filter, counts/text/value reads and bounded read-only waits.
- Tab-targeted keypresses, text clipboard access, history search and `dom_cua` ref aliases.
- One-shot `tab.download(ref)` / `locator.download()` using the existing scoped extension
  collector, not a second fetch. Completed artifacts are published privately under
  `MACOS_COMPUTER_USE_DOWNLOAD_DIR` or the Rust downloads cache. The current bound is 16 MiB;
  partial artifacts are not published and uncertain clicks are never replayed.
- Both legacy `tab.typeText(target,text)` and the focused-text convenience form.

These are explicit API subsets. Full Playwright evaluation/events/routing, arbitrary locator
chaining, browser tracing/recording, coordinate input, isolated-profile launch and cross-origin
frame actions still require their remaining migration work. Unsupported options refuse.

Content requires extension protocol 4 and the same app-owned engine socket identity as the
MCP server. Old or unpaired hosts refuse content. Each command checks current operator and
app/site policy; the host also monitors policy to stop queued/in-flight clients. Snapshots
bind refs to a document and task, consume authority per action, and detect trusted user input.
Screenshot output masks detected password fields and frame regions, refuses incomplete or
changed capture geometry, and does not grant coordinate input authority. It is not atomic
evidence of page state. Reset/disconnect releases handles; marked deliverables retain the
existing extension ownership rules. Uncertain actions are recorded and never replayed.

The GPUI preview has native application menus and a permission/control window. Pause/Resume,
Stop all and per-browser Stop use app-owned engine state. Permission checks refresh off the UI
thread on demand and window activation; opening Settings does not imply permission was granted.
Browser status distinguishes protocol reload and app pairing requirements. The preview now has
General, Appearance, Blocked, Activity and Advanced pages, with native Settings/Timeline menus,
readback-backed preferences, category/app/site blocks, menu-bar visibility, sound selection,
foreground policy, login-item status, cursor size/label/colour/motion/shadow controls and history
retention/export/clear. Unknown preference keys are preserved. VM mode uses the test domain.
Login registration requires a signed Rust `.app` whose executable is actually `mcu-app`; a bare
preview cannot accidentally register the Swift production bundle.

Native request metadata feeds a bounded 2048-entry activity ring. `cua.getActivity` reads only
its owning session. Browser mutations add best-effort metadata reports through a bounded
background queue. No input text, window title, URL or screenshot is retained in the timeline.
The app's single coalescing writer retains at most 2048 entries / 8 MiB and configurable 1–365
day retention, with atomic snapshots and exclusive exports. Corrupt/unknown history is preserved
and shown as an error until an explicit clear. Clear serializes with the writer; shutdown flushes
within a bounded wait. This is separate operator history, using the existing engine outcomes;
telemetry remains the diagnostic trace authority.

Cursors are nonactivating, click-through panels, one per native session, ordered immediately
above the target window; the soft shadow is below it. Stop, pause, disconnect and turn-end clear
presentation. Window movement/loss hides stale presentation. Active geometry checks run at 4 Hz;
there is no polling when idle. Core Animation handles waiting/press feedback and respects Reduce
Motion. Browser cursors retain their existing extension renderer. The global Stop shortcut uses
a passive event monitor; missing Accessibility permission does not trigger a prompt.

Permission-preserving installation/restart, the remaining capture-privacy/setup controls,
activity thumbnails/notifications/keep-awake parity, and the broader compatibility items above
remain pending. The Swift app is still the production default.

Prepared VM coverage adds `rust-browser-api` (real Chrome/extension/native host/MCP, refs,
privacy pixels, site policy, Pause and reset cleanup), compatibility assertions in `rust-js-app`,
real menu/readback/pixel assertions in `rust-app`, locator/download assertions in
`rust-browser-api`, and the headed native-fixture/journal `rust-presentation` suite. These cases passed in the selected 22-suite macOS 27 gate at
`/Volumes/iulianT7/mcu-vm/mcu-macos-27/out/2026-10-31T19-06-10-254Z/summary.json`
(source `4afcce75a62a8ab2d61c62522a62e2ba8f7a21bdfa02feb977da75d09c23d44b`).
Later refactors require their own gate; remaining API/installation parity is still open.

`getAXState({emit:false,disableDiffing:true})` returns a full compact text tree. Rows carry
a displayed numeric index and a snapshot-qualified `@<observation>:<native-id>` ref. In
migration-probe mode, each action consumes the wrapper's observation; explicitly observe
before the next action, even after a refusal.
It never guesses a replacement target, auto-refreshes a ref or replays a failed cell. The
engine revalidates the original authority at dispatch. `getLastResult` exposes a copy of
the last successful result; a successor is not silently substituted for previously seen refs. In production compatibility mode, a settled no-image action's successor may serve privately as the source of the next hidden refresh in the same cell. It is one-use, never published, never remaps refs and does not survive the cell; a later cell needs an explicit read. Any uncertain action outcome also needs one.
In production compatibility mode, a read with no previous formatted tree returns the full
tree; later reads normally return a diff. Set `disableDiffing:true` to request the full tree.
Migration-probe mode always formats the full tree.

The lower-level `cua.call("native.observe", {app, limit?, max_depth?, includeBlockers?})`
returns structured passive AX evidence. `cua.call("native.action", {...})` accepts only the
typed implemented actions and a one-use observation issued to this JavaScript session and
generation. Foreign, consumed and reset-generation tokens refuse before native dispatch.
The small ownership index is bounded to 64 entries; native identity/expiry stays in the engine.

Direct MCP and JavaScript share `EngineCaller`, session ownership, cancellation and bounded
cleanup. Cell deadlines/reset tokens reach this boundary and trace context reaches native
spans. Native exceptions expose `code` and bounded `details` including the native code,
outcome and delivery classification. A failed cell reports up to 64 attempted actions using
metadata only, including earlier actions that completed before a later JavaScript exception.
Delivered input is not a claim of application-level persistence. Never replay the cell.

For an action that requests a screenshot, image-output failure preserves the original
output error and reports the known delivery status, `requiresObservation: true` and
`replay: false`. The cached app object requires an explicit fresh read before its next
action, and `getLastResult()` preserves the action outcome without exposing the undelivered
observation or image IDs. A failed screenshot emission does not clear that requirement;
`getScreenshot({emit:false})` returns the bytes to the caller and is an explicit read.
This safeguard belongs to that cached app object, rather than imposing a session-wide ban
on observation-free raw calls or other app objects. Engine ownership and one-use checks
still apply to every authority, and callers must not replay an uncertain action.

`waitForInputMs` opts an action into at most 5000 ms of input-lock contention waiting, still
bounded by the cell deadline. The default remains immediate `action_busy`. At most four
requests per engine process wait, leaving host admission capacity for reads/cancellation
alongside the active writer. Queueing is not FIFO fairness. Native policy/intervention/target
checks run after ownership is acquired; atomic batches retain their existing lock scope.
The engine trace records `inputWaitMs` without content.

`getScreenshot({emit:false, windowId?})` returns PNG bytes through a binary bridge and preserves
the engine's capture policy/redaction checks. It is not a paired/atomic AX+image observation and
does not authorize coordinate input. `nodeRepl.emitImage` accepts `Uint8Array` subviews,
`ArrayBuffer`, `{bytes, mimeType:"image/png"}` or a PNG data URL. Local/remote file URLs, JPEG
and animation are not supported by this candidate. Limits are 8 MiB per image, four images
and 16 MiB total per cell, 8192 pixels per side and 16,777,216 pixels. PNG rows/CRCs are decoded
under a bounded allocation limit without allocating a second complete frame. Image bytes
never enter the 1 MiB JSON bridge or text output. Binary completion values print a byte-count
summary, and no inactive-cell callback may emit an image.

Host checks/build and VM evidence are separate. Guest execution is deferred at the user's
request. New cases in `rust-js`, `rust-js-images`, `rust-js-app`, `rust-engine-ipc` and
`rust-js-native-cancel` await the VM gate; historical evidence below does not certify them.
The [Rust gateway backend](rust-session-runtime.md) enables the same candidate over reconnecting
gateway sessions without a Node/TypeScript runtime.

## Previously verified runtime checkpoint

The embedded evaluator, generation/cancellation rules, timers, serialization, privacy and
historical runtime evidence are documented in the [runtime contract](rust-javascript-runtime.md).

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
