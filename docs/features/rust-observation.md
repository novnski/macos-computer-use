# Rust observation parity

Status: RM-024A identity/graph/settable and RM-024B adaptive read-budget/renderer checkpoints complete
on 2026-10-20. Blocker and compact production formatting are RM-024C.

## Stable native identity

Rust element IDs are now assigned by a bounded engine-wide registry keyed by process and exact
native `AXUIElement` identity (`CFEqual`), not traversal position or `CFHash` alone. The registry
retains Core Foundation references behind one serialized mutex and caps itself at 50,000 entries.
The accessibility crate marks its wrapper non-`Send` conservatively; a small documented wrapper owns
the retained immutable reference and is `unsafe Send` because macOS AX references are thread-safe and
all registry access is mutex-serialized.

IDs remain `rN` for compatibility, but the same element keeps its ID when repeated reads reorder
nearby nodes, when an action successor refreshes it, and when another window opens. Each stored
observation also keeps the identity hash internally (never serialized) so action validation still
binds the exact retained native target and compares role/subrole/identifier/title/description,
secure/settable/value/selection/frame state before mutation.

## Parent graph and settable state

Every non-root row includes `parentId`, naming an earlier row exactly one depth above. Secure controls
remain leaves and never trigger AXValue, children, selection or settable reads. For non-secure value
controls only—checkbox, combo box, pop-up, radio, slider, text area and text field—the bounded
traversal reports `settable: true|false` from AXValue settable state. Unrelated roles omit the field,
avoiding one extra AX message per node across large static trees.

## Evidence

- red graph/settable gate (`rust-observe` and `rust-values` failed as intended):
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-20T08-20-23-304Z/summary.json`;
- red cross-window renumbering gate:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-20T08-22-38-249Z/summary.json`;
- focused green for graph, repeated-read identity, settable privacy and successor identity:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-20T08-29-00-554Z/summary.json`;
- exact 31-suite matrix: all three RM-024A suites and 27 others passed; the key-window fixture alone
  missed its initial secondary active window:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-20T08-31-56-436Z/summary.json`;
- exact isolated key-window retry: pass:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-20T08-39-26-933Z/summary.json`.

## Adaptive AX read budget

One request-local budget now owns root selection and every traversal message. It sets a per-element
timeout no later than the absolute 15 s observation deadline and restores the default timeout on all
touched elements when the request ends. An instant `kAXErrorCannotComplete` is an absent/temporarily
unavailable read, not a strike. A cannot-complete consuming at least 80% of its allowance is a real
timeout: the first gets one bounded 3 s retry; success raises later per-read allowance. Three real
timeouts stop all further AX IPC.

A partial tree keeps usable rows, marks `truncated`, and adds
`appUnresponsive: {timedOutReads, stopped}`. When root selection/traversal yields no usable row after
timeouts, the call returns typed `app_unresponsive`; screenshots and later fresh observations remain
available. `truncatedByTime` separately distinguishes the absolute deadline from strike exhaustion.

The native fixture measures:

- one 1.25 s slow role read: 1.273 s wall, 11 elements, no unresponsive diagnostic;
- three 4 s hung role reads: 6.048 s wall, 3 usable elements, exactly 3 strikes, stopped/truncated;
- SIGSTOP process: 6.039 s wall, typed `app_unresponsive` after 3 root-read strikes.

Evidence:

- red missing-diagnostics run:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-20T08-45-07-389Z/summary.json`;
- final focused artifact with scenario measurements:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-20T09-06-45-626Z/summary.json`;
- exact 31-suite matrix: B1 and 28 other suites passed; focus/key-window cumulative-state fixtures
  flaked:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-20T08-56-42-621Z/summary.json`;
- exact isolated retries: pass:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-20T09-04-32-705Z/summary.json`.

## Chromium renderer accessibility

For detected Chromium-family bundles only, the Rust engine requests renderer accessibility once per
process through the same adaptive budget. It tries `AXManualAccessibility=true` first. When rejected,
it requests `AXEnhancedUserInterface=true`; Chrome may report not-implemented even though that request
publishes its `AXWebArea` roughly two seconds later. A process status cache prevents repeated observe
calls from resetting publication and reports `{manualAccessibility, enhancedUserInterface,
requestedOnce}`. Other app families receive neither attribute.

The focused Chrome-for-Testing fixture removed `--force-renderer-accessibility`. Its red run repeatedly
returned only Chrome UI for 15 seconds. With the Rust request, ordinary repeated observations discover
the labeled DOM scroller/drag target, then all trusted native wheel/foreground-drag cases pass. The
status recorded `manualAccessibility: refused`, `enhancedUserInterface: requested`,
`requestedOnce: true`.

Evidence:

- flag-free red:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-20T09-10-23-077Z/summary.json`;
- final focused renderer plus hardened foreground drag:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-20T09-32-15-953Z/summary.json`;
- exact 31-suite matrix: renderer and 29 other suites passed; one background-drag geometric receipt
  assertion coalesced a corner under load:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-20T09-35-29-258Z/summary.json`;
- exact isolated drag retry: pass:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-20T09-43-31-949Z/summary.json`.

## Production presentation contract

RM-024C1 keeps the engine's retained observation/target graph private and presents the production
MCP contract at the server boundary:

- `mcu_rust_observe` returns compact text by default. `format: "json"` returns a compact JSON
  envelope, while `structuredContent` always carries `{ok:true,data}` with the full typed fields.
- `filter: "interactive"` retains controls, focused rows and structural window/menu anchors. The
  native observation still retains every target, so a visible id authorizes the same one-use action.
- wire rows use `elementId`, `parent` and `bounds`; explicit JSON omits default-valued fields while
  structured content retains depth, secure state and native diagnostics. Long text is JSON-quoted
  and capped at 500 visible characters only in the model-facing text form.
- observations include an ISO timestamp, whole-second and precise millisecond lifetimes, and real
  CoreGraphics window ids/titles/bounds only after a one-to-one match to AX windows owned by the
  exact pid. Headless displays can expose different AX/CG origins, so the join uses ownership,
  dimensions and title rather than assuming the two APIs share an origin.

The failure contract reuses the pre-implementation cases in
[`perception-budget.md`](perception-budget.md): compact ids remain valid, filtering cannot discard
native authority, values cannot break line framing, structured clients keep the full contract,
status/truncation stays visible, and secure values remain redacted. The Rust fixture additionally
fails if default output is JSON, structured content is absent, legacy `id`/`parentId`/`frame` names
escape, JSON retains default fields, filtering loses the window anchor, or window metadata is not a
real positive CoreGraphics id.

The exact matrix also exposed two pre-existing focus-monitor races while repeatedly constructing and
destroying app-owned engines. The polling thread no longer joins itself when it temporarily owns the
last `Arc`, and a successful restore records the target as no longer frontmost immediately, so a
rapid reactivation is observed and counted even before the next poll. Existing cancellation and
focus-guard E2Es cover both paths without sleeps.

Evidence:

- red raw-JSON/default-output contract:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-20T09-52-50-255Z/summary.json`;
- focused production output/filter/window contract: pass:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-20T10-06-36-618Z/summary.json`;
- focused cancellation/focus transition race gate: pass:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-20T10-48-06-997Z/summary.json`;
- exact 31-suite matrix: every candidate/touched suite passed; 30/31 overall, with only the known
  key-window fixture missing its secondary-window activation before it called the product:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-20T10-50-19-098Z/summary.json`;
- isolated key-window retry: pass:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-20T10-58-24-703Z/summary.json`.

## Target-owned blocking UI

RM-024C2A adds `includeBlockers: true` to the Rust observe schema. The option is explicit all the
way into `ObserveOptions`: ordinary observations make no `AXModal` read and expose neither modal
metadata nor a blocker field. An opted-in read adds one bounded `AXModal` attribute read only for
window/sheet roles, then classifies the already-read tree in the Rust MCP presentation layer.

The report matches the production names and policy for target-owned UI:

- `AXSheet` is `app_sheet`, window-scoped, blocking and ordinary/dismissible;
- an `AXWindow` with `AXModal=true` is classified as alert, panel, dialog or titled modal window;
- static text only supplies a 600-character message; secure fields stay `[REDACTED]` in the tree and
  are represented only by `hasSecureField: true` in blocker context;
- up to 12 button titles and their existing stable `elementId`s are included, so no second AX walk
  or synthetic target registration is needed;
- window ids are matched only to the app's AX-owned CoreGraphics windows, and attached sheets carry
  their parent window id when the bounded tree exposes that relation;
- default text contains the same blocker summary as structured content, while the default
  `includeBlockers: false` path remains byte- and read-compatible with RM-024C1.

The native fixture presents an inactive `NSAlert` sheet containing static text, two buttons and a
secure field. It verifies camelCase schema publication, explicit omission, alert classification,
button-id reachability, secret absence from both forms and unchanged foreground.

Evidence:

- red missing blocker report:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-20T11-10-26-714Z/summary.json`;
- strict explicit-read sheet contract: pass:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-20T11-26-01-692Z/summary.json`;
- expanded 32-suite matrix: 31/32 pass; `rust-read-budget` alone missed an out-of-band fixture
  command before its first product call:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-20T11-27-57-197Z/summary.json`;
- isolated read-budget retry, including slow/hung/SIGSTOP cases: pass:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-20T11-36-03-707Z/summary.json`.

## Protected-process window context

RM-024C2B1 extends an explicit blocker observation with one front-to-back
`CGWindowListCopyWindowInfo` snapshot. Rows are bounded to on-screen, non-transparent windows at
least 40×40 points. For each owner, the existing protected-bundle/executable policy determines
whether it is security, permission, Gatekeeper or system-alert UI. The path deliberately performs
no AX read against that PID and returns no message or buttons: its row is `readable:false`,
`protected:true`, `agentMayDismiss:false` and carries only owner/window metadata.

Relation to the target is computed from the same snapshot. A protected window in front of and
intersecting an on-screen target window is `blocksTarget:true` with
`reason:"covers_target_window"`; an unrelated protected window remains visible context with
`reason:"on_screen"`. Target-owned AX blockers from C2A and protected rows share one typed engine
`Blocker` schema and one presentation list.

The opted-in result and engine trace expose only bounded counts in `blockerScan`: total window rows,
eligible geometry rows, unique protected processes and emitted blockers. These counts contain no
window text and made an option-propagation bug observable: the operator authorization boundary had
rebuilt `ObserveOptions` without `include_blockers`, so the native scan was never reached. The flag
is now preserved across that boundary; successor reads still default to no blocker scan.

The E2E launches a clearly labeled ordinary stand-in whose bundle is added to protection only in the
server environment. It first proves WindowServer sees a positive window id and direct observe is
refused as `security_dialog_protected`; then it proves the ordinary target's explicit blocker read
reports that exact protected owner/window without reading the stand-in's AX text or changing focus.
The final artifact recorded 49 window rows, 48 eligible rows, one protected process and one protected
blocker.

Evidence:

- red C2A-only report (protected owner absent):
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-20T11-41-12-289Z/summary.json`;
- focused protected owner/relation/privacy gate: pass:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-20T12-30-35-034Z/summary.json`;
- exact 32-suite matrix: 29/32 pass; three unrelated short-deadline/fixture cases failed during a
  uniformly slow run:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-20T12-11-46-186Z/summary.json`;
- exact isolated retries (`rust-press`, `rust-engine-deadline`, `rust-scroll-routing`): pass:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-20T12-21-19-543Z/summary.json`.

## Ordinary foreign modal context

RM-024C2B2A uses the protected-window snapshot's ordering and geometry to identify foreign windows
that are in front of and intersect the target. It examines at most four ordinary foreign PIDs under
one one-second `NativeAxReadBudget`. A row is reported only when a matching AX window explicitly has
`AXModal=true`, `AXDialog` or `AXSystemDialog`; it is visual context, never target authority:
`kind:"other_process_modal"`, `scope:"visual"`, `blocksTarget:false` and
`reason:"occludes_target_window"`.

The foreign summary walks at most 200 nodes to depth 14. It reads static text (40 rows, 300
characters each, 600-character joined message) and at most eight button titles. Secure controls are
leaves represented only by `hasSecureField:true`; text fields, text areas, search fields and combo
boxes are never read. It registers no foreign element IDs and performs no action, AX write, focus,
raise or capture. Scan diagnostics add inspected foreign PID, emitted modal and timeout-strike counts.

The first otherwise-green fixture exposed an unrelated full-screen Notification Center background
notice being treated as a foreign modal, including its text. Known macOS system surfaces (Control
Center, Notification Center, Dock, WindowManager, Spotlight and menu/input agents) are now excluded
from ordinary foreign AX reads; protected prompt agents and System Settings keep dedicated paths.
The final fixture requires exactly one intended foreign modal, zero timeout strikes, one bounded
message/button, no secure value, no Notification Center row and unchanged foreground.

Evidence:

- red B1-only report (foreign modal absent):
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-20T12-36-10-368Z/summary.json`;
- final focused foreign-modal/privacy gate: pass:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-20T13-15-46-770Z/summary.json`;
- exact 32-suite matrix: 29/32 pass; three unrelated short-deadline/event-coalescing/fixture-clear
  cases failed under load:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-20T12-52-13-072Z/summary.json`;
- warm isolated retry: drag and pointer pass, 500 ms engine deadline still missed on the warm VM:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-20T13-02-23-305Z/summary.json`;
- cold isolated engine-deadline retry: pass:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-20T13-07-41-356Z/summary.json`.

## System Settings sheets and file-panel exclusion

RM-024C2B2B1 recognizes System Settings by its production bundle id or the additive
`MACOS_COMPUTER_USE_EXTRA_SETTINGS_BUNDLE_IDS` test hook. At most two Settings PIDs share a
two-second AX budget. The scan reads only top-level windows and direct sheets, deduplicates retained
sheet identities, and checks the sheet and parent `AXIdentifier` before any content summary.
`open-panel` and `save-panel` candidates are skipped at that point, so their file names, static text,
buttons and fields never enter a result or trace.

Every remaining Settings sheet is a protected `system_permission` row with
`agentMayDismiss:false`. It reuses the bounded static-text/button summary, exact owner and
front-to-back target relation; the report carries Settings process, emitted sheet, skipped file-panel
and timeout counts. The background fixture presents one permission-worded sheet and one fake
open-panel sheet containing a unique filename sentinel. Acceptance requires exactly one protected
Settings row, one pre-summary file-panel skip, no sentinel anywhere, zero focus changes and no input.

The matrix also made the foreground target-exit outcome deterministic. A terminating app can leave
the foreground before `kill(pid, 0)` reports `ESRCH`; physical-input checkpoints now also consult
`NSRunningApplication.isTerminated` and remap a concurrent foreground change to `app_terminated`.
Held input release, previous-app restoration and no-replay semantics are unchanged.

Evidence:

- red settings report absent:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-20T13-23-49-677Z/summary.json`;
- exact-source Settings/file-panel gate: pass:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-20T14-09-29-594Z/summary.json`;
- blocker plus repaired pointer-termination focused gate: pass:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-20T13-49-53-796Z/summary.json`;
- exact 32-suite matrix: 31/32 pass; the unrelated drag fixture missed its clear-generation update:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-20T13-52-44-159Z/summary.json`;
- isolated drag retry: pass:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-20T14-01-57-232Z/summary.json`.
