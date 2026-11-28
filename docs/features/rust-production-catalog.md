# Rust production catalog and compatibility boundary

This is an implementation ledger for RM-050/RM-080, not a production cutover receipt.
Compilation and real VM acceptance belong to the integrating root task. Historical migration
passes do not certify this candidate. The failure inventory was written before implementation in
[production-catalog-failures](../rust-migration/production-catalog-failures.md).

## Catalog source and selectors

The audit captured all 42 tools from the historical TypeScript SDK registrations in `src/server.ts`
and its registration modules at source commit d8fe0c5. The immutable independent baseline in
`e2e/fixtures/public-catalog/` records the catalog SHA256, source module/lockfile hashes and capture
program commit. That historical capture performed only initialize/tools/list, never invoked a tool
and killed its discovery child without browser cleanup. Production acceptance reads the frozen
legacy receipt, not a live retired runtime or the Rust product’s own catalog data. The seven
`crates/mcu-server/src/catalog-*.json` files preserve the titles, descriptions, annotations,
input schemas, defaults and output schemas. They contain data; no TypeScript handler executes
inside the Rust server.

| Entry point | Contract |
| --- | --- |
| `mcu-server --catalog [--client NAME]` | Authoritative public `{tools:[...]}` JSON before telemetry, recovery, engine construction or JavaScript startup; safe for host schema/token-budget checks. |
| Normal stdio + `MACOS_COMPUTER_USE_RUST_CONNECTED_SERVER=1` | Public MCP server; requires the real app-owned `MACOS_COMPUTER_USE_ENGINE_SOCKET`. |
| `MACOS_COMPUTER_USE_MIGRATION_PROBE=1` | Explicit migration catalog with `mcu_rust_*` names. May use a supplied app socket; embedding is allowed only in this explicit mode. Mutually exclusive with connected mode. |
| `mcu-server --worker-stdio` / `--stdio` | Production NativeWorker JSON line protocol over the app-owned engine. No embedded fallback. |
| `mcu-server --daemon ABSOLUTE_SOCKET` | Same JSON protocol for same-user Unix-socket clients. Private directory/socket, persistent advisory lock, bounded connections and independent session ownership. Sessions never move to another engine: when the app process that answered the daemon's startup health exits (kqueue `NOTE_EXIT`, PID and start time checked), the daemon removes its socket and exits, so the next client start launches a fresh daemon and worker. Its lock file adds `engine <pid> <start>` for that owner; a client that ends an unresponsive daemon ends that exact process too (uid and start time checked). |

`MACOS_COMPUTER_USE_TOOL_PROFILE` retains the exact core (18), full (42) and js-only (3)
profiles. Unknown profiles fail. Worker method adaptation can use the full implementation even
when the MCP profile is core; this does not broaden tools/list. `--catalog` honors the same
profile and structured-result settings as the connected server.

The raw worker defaults to the normal app engine socket when no override is supplied. It never
starts an unsigned embedded engine. The app launcher must establish the real app's readiness
before connecting. App-owned test/activity configuration remains on that app; compatibility CLI
flags must match the corresponding launcher environment rather than silently changing it.

## Complete public tool audit

Each retained tool is listed below. Routes are implementation ownership, not runtime pass claims.

| Tool | Rust owner / route |
| --- | --- |
| `js` | `mcu-js` actor, native/browser bridges, per-cell deadline and output/effect journal |
| `js_reset` | Same connection's generation reset; bindings discarded, ordinary apps/tabs stay open |
| `turn_ended` | Browser temporary-resource cleanup, then app operator/task cleanup; canonical connection lease remains |
| `macos_feedback` | Actual app feedback/presentation cache and engine-owned session state |
| `macos_permissions` | Passive native WorkerPermissions readback; no permission grant is inferred |
| `macos_activity` | Session-scoped metadata timeline |
| `macos_list_apps` | Engine application snapshot with includeBackground filtering |
| `macos_menu_extras` | Desktop read/action and exact one-use list/item authority |
| `macos_notifications` | Desktop notification read |
| `macos_dock` | Desktop Dock read |
| `macos_consent` | Read-only host-approval compatibility status, blocklists, privacy and Stop state |
| `macos_observe` | AX-only fast path or guarded Perceive with image/OCR/marks options |
| `macos_read_text` | Native on-device OCR plus retained geometry and one-use visual targets |
| `macos_find` | Fresh native observation, matching controls, compact/text or structured result |
| `macos_zoom` | Session-owned retained capture; no new capture |
| `macos_blockers` | Native passive blocker report |
| `macos_wait` | Full compatibility wait conditions, native observers and bounded cancellation |
| `macos_shortcuts` | Structured CLI/App Intents service |
| `macos_script` | Structured service and independently signed least-privilege Rust Scripts helper |
| `macos_start_app` | Exact lifecycle resolution, document open and placement ownership |
| `macos_activate_app` | Fresh system authority and user-owned foreground policy |
| `macos_agent_desk` | App-owned virtual display / window ownership |
| `macos_click` | Compatibility input target + common action contract |
| `macos_set_value` | Native AX value action + common action contract |
| `macos_type_text` | Focused compatibility input, substitution/key/value policy + common contract |
| `macos_press_key` | App-menu shortcut or observed focused key route + common contract |
| `macos_secondary_action` | Exact observed and freshly available AX action string |
| `macos_select_text` | Native text selection + common contract |
| `macos_scroll` | Compatibility input target/wheel route + common contract |
| `macos_scroll_to` | Precise native AX reveal/position/page service |
| `macos_menu` | Bounded app menu read or exact app/observation-authorized invocation |
| `macos_drag` | Whole-path compatibility input with explicit coordinate authority |
| `macos_move` | Native hover route + common contract |
| `macos_context_menu` | Observed element or point menu list/choose/dismiss service |
| `macos_quit_app` | Lifecycle quit/explicit force, blockers, caller ancestor protection and finite wait |
| `macos_screenshot` | Guarded window or display perception, privacy masks, image budgets and geometry |
| `macos_layout` | Native desktop topology plus actual placement watcher state |
| `macos_window` | Fresh window authority and native window/display actions |
| `macos_record` | Session-owned native recording, exact duration, list/stop-all and caller directory |
| `macos_batch` | App-owned native batch under one input admission, no JS replay loop |
| `macos_workflow` | Saved workflow recording/storage/semantic replay and divergence reports |
| `macos_teach` | Engine-owned teach execution with actual app overlay readback |

Common action options remain `expect`, `settleMs`, `effect: "full"`, `includeScreenshot`,
foreground lease timing, `summary` and the JS-only bounded `waitForInputMs`. They wrap real
native requests in ActionContract. A partial/uncertain result retains its action information;
no adapter retries an input. A workflow report with `report.ok=false` is still a successfully
returned report unless the service itself failed.

`macos_activate_app` and `macos_window` read and act in one call. A read that issues no authority
refuses with `delivery: "not_delivered"` and says why: `intervention_monitor_unavailable`,
`user_interaction_active` (with `quietRemainingMs`), `user_intervention_requires_observation` or
`observation_incomplete`. In the private VM an incomplete read also carries `readDiagnostic`: a
reason code plus the number and AX error of the first failed structural read, counts only. With a
complete read, the default foreground policy `never` still refuses activation with
`foreground_blocked_by_policy`.

The public recording schema has no `label` field in the audited source. Raw recording requests
retain the backend label; public schemas do not claim an unapproved extension.

## JavaScript facade audit

The native facade retains these surfaces from `src/cua.ts` and its service factories:

| Surface | Retained methods |
| --- | --- |
| Entry/state | getState, initialize, rewriteDocumentation, listApps, getApp |
| Perception | getAXState, getScreenshot, getAXStateAndScreenshot, getPixel, readText, getMarks, zoom |
| Input | click, drag, hover, contextMenu, scroll, setValue, selectText, performSecondaryAction, typeText, pressKey, paste |
| AX precision | scrollIntoView, scrollTo, scrollPage, getMenu, invokeMenu, getBlockers |
| App/window | activate, background, quit, getWindows, setWindowFrame, moveWindowToDisplay, moveWindowToAgentDisplay, minimizeWindow, unminimizeWindow, enterFullScreen, exitFullScreen, raiseWindow, closeWindow |
| Waiting/video | app.waitFor, cua.waitFor, record, getLastLease |
| Metadata/topology | getActivity, keepDisplayAwake, getLayout, systemUI.menuExtras/openMenuExtra/selectMenuExtra/notifications/dock |
| Structured | shortcuts.list/run/appActions, runScript |
| Workflows | record/stop/cancel/status/list/get/remove/run/demonstrate, teach |
| Rust extensions | Snapshot-qualified refs, press, insertText, getLastResult, explicit cua.call |
| Browsers | Existing browser entry points and tab facade; implementation and exact Page/Locator subset are owned by the browser lanes |

Production app actions perform a fresh read before dispatch. Numeric targets must resolve to
exactly one control with matching identity and frame. Screenshot coordinates require a matching
window/layout; after an action the stronger state check applies. An uncertain attempt requires an
explicit state read before another action. Qualified refs remain one-use and generation-scoped.
Probe mode preserves its stricter explicit-observation behavior.

Production getAXState retains diffing by default; disableDiffing requests the full tree. Internal
ref UUIDs are excluded from the diff comparison. getApp emits a complete initial tree. Programmatic
code that parses a complete later tree should request disableDiffing explicitly.

The evaluator's Node utility compatibility is implemented by Rust and QuickJS, with bounded IO.
It does not silently spawn Node or import the retired TypeScript server. Native addon compatibility
and unsupported Playwright methods remain explicit API decisions, not implied full runtime ABIs.

## Wire formats, errors and client adaptation

MCP native tools return `{ok:true,data}` or `{ok:false,error:{code,message,details?}}` with
isError on actual tool failures. Raw worker replies are `{id,ok,result}` / `{id,ok:false,error}`;
flattened `{id,method,...fields}` and nested `{id,method,args}` requests are both accepted.
Optional progress frames carry the same id. Deadlines start when the line is received, include queue/startup time and pass through the controlled engine boundary without renewal. EOF cancels and drains admitted requests.
For MCP stdio backed by pipes or Unix sockets, progress uses reactor-backed, abortable I/O and
each active progress token is reserved within its own session. A duplicate active token or a
token over 256 bytes is suppressed without changing the call. If either stdio descriptor is another type, ordinary
stdio remains available and progress notifications are suppressed because safe output abort
cannot be guaranteed. When output is congested, a progress note that has not started is dropped
and the session continues. A note that has started writing gets one second to finish; after that
the MCP session aborts before any terminal result can overtake it, and callers must observe before
deciding what happened. The E2E congests output through a FIFO it stops reading, because Bun's
`child.stdout.pause()` does not stop delivery from a child process. On the engine socket, a terminal
frame has at most ten seconds in total, so a slow peer cannot renew the write by accepting a little
at a time. The socket is then closed and the caller reports unknown delivery. Each send carries a
short `SO_SNDTIMEO`, because `MSG_DONTWAIT` does not stop a macOS AF_UNIX send from waiting for buffer
space: measured, a large send sat blocked until its peer closed, so the budget never applied. The
E2E's slow peer reads once a second.
Batch progress identifies the last validated step entered. It does not assert that the step
is still executing or that any input was dispatched; its fractional part is liveness since
that entry, not a measured percentage of completion.
Canceled request IDs retain bounded session tombstones so a late result cannot be mistaken for
a reused ID. A duplicate active ID or exhausted tombstone capacity closes the session before
admitting another request; reconnect and observe rather than replaying uncertain work.
`wait_cancel` targets opaque wait IDs; `cancel` targets an in-flight request ID. A daemon sibling
cannot use another connection's observations.

Nested native observation rows adapt `id/frame` to public `elementId/bounds`. Direct MCP action
successors use compact text lines with explicit truncation counts, while raw worker clients retain
full metadata rows. Image bytes travel in MCP image content; raw worker clients receive the original
base64 image fields restored from that content, including nested batch/teach captures.

Documented public error aliases remain accessibility_permission_required,
screen_recording_permission_required, app_not_running, ambiguous_app and consent_denied for the
corresponding Rust diagnostics. Probe tools retain their engine error spellings. Native JS error
objects preserve the actual native code/details; a permission error can trigger only the documented
read/capture fallback, never a replay of an uncertain action.

`MACOS_COMPUTER_USE_STRUCTURED_CONTENT=auto|on|off` and
`MACOS_COMPUTER_USE_IMAGE_OUTPUT=auto|inline|file` retain the existing client policy. Codex's
single-form client receives content without a competing structuredContent field/output schema.
Direct image-capable clients receive inline images. Gateway clients with unknown outer image
support receive private image-file metadata, not base64 text. Files are session-owned, mode 0600
inside a 0700 owner directory, expire after 30 minutes and are removed on acknowledged disconnect.
Large text uses session-scoped resources or gateway files, preserving the full result.

App strings are labelled as untrusted data. Pure arithmetic JS output stays unchanged. Native
client/summary metadata is bounded and sanitized before the engine activity timeline. Fixed public
MCP tool labels and trace metadata preserve gateway/server/app parentage without logging unknown
user-supplied tool names.

Raw ping/health/worker_health use the actual app's reserved health lane before binding construction. Reader capacity is separate from binding capacity so queued ordinary work does not consume every health admission slot. Health preserves the app PID/start/instance/build identity and adds the actual Rust proxy PID/start/executable/SHA256, runtime and transport markers for socket attestation. The daemon lock identifies its own proxy process; app reaping must use separately verified app identity. VM-private fault aliases route to genuine app-owned diagnostics under its immutable private-engine guard, never proxy sleeps or prebuilt fixture success.

## Ownership and acceptance

SessionConnected is acknowledged before native/browser binding resources are constructed.
Normal EOF/SIGTERM cancels work, waits for the JS actor fence and browser shutdown, and only then
sends SessionDisconnected. turn_ended affects task feedback and temporary resources, not the
canonical connection lease. Images/refs/uploads/recordings/workflows remain scoped to their owner.

Failed cleanup retains its canonical lease. Abrupt process death cannot acknowledge cleanup;
PID death alone is not evidence that isolated browser profiles or other resources disappeared.
Verified recovery/guardian handling and its VM fault gate remain separate acceptance work. This
ledger does not claim that SIGKILL cleanup passed.

The new production evidence is produced by rust-js-app's connected catalog/worker helpers:

- production-catalog.json: all 42 schemas/annotations/output schemas, profiles, Codex/Claude/gateway
  output shape, real inline PNG, private image readback, persistent/sibling/reset JS and numeric
  sequencing readback.
- production-worker.json: real app PID/build identity, flattened/nested JSON requests, restored
  image bytes, wait/EOF cleanup, daemon ownership and busy-shutdown preservation.
- rust-telemetry-correlation: real Rust gateway sessions with deliberately missing Node/legacy
  paths; incoming trace validation, redaction, complete parent chains and refused route traces.

The integrating root task must run the required build/format/lint gates and the real VM suites on
one exact build, including ordinary protocol/runtime/native/browser/workflow/interface coverage.
No host GUI, permission prompt, fixture, installation, benchmark, VM or production default switch
was performed by this lane.
