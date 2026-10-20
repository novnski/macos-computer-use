# Rust blocker context

This continues the [Rust observation parity](../features/rust-observation.md) work for RM-024C2.
All blocker reads are explicit, bounded and passive; protected entries remain user-only. The
canonical active/pending status stays in the [migration tracker](../RUST-MIGRATION-TASKS.md).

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

## Standalone blocker report

RM-024C2B2B2 publishes `mcu_rust_blockers({app?})` with read-only, non-destructive, idempotent and
closed-world MCP annotations. A target-specific call resolves ordinary and protected apps through a
blocker-specific policy boundary; without a target it reports only protected and Settings context.
Both modes reuse the exact native scan used by `includeBlockers`.

For an ordinary target, the engine performs a passive bounded observation with blocker context but
does not request Chromium renderer accessibility, begin intervention monitoring or insert anything
into `ObservationStore`. The server classifies target-owned rows, merges native external rows and
clears every `buttonElementId`. The report contains `target`, `blockers`, `blocked`, `checkedAt`,
`windowNamesReadable` and bounded scan diagnostics—never `observationId`, elements or any action
authority. A protected target skips AX entirely and remains visible as `target_is_system_ui`;
system-only reports have `target:null` and every row has `blocksTarget:false`.

The focused fixture verifies catalog annotations and all three modes against the same target sheet,
protected owner, foreign modal, Settings permission sheet and skipped file panel. Its saved artifact
contains the standalone reports separately from the two observation results.

Foreground target-exit E2Es now assert the actual concurrency contract: after dispatched input,
either `app_terminated` or `foreground_changed` may win when process termination and focus loss race,
but the result must be an error that says `do not replay`, releases held input and restores the prior
app/window/cursor. The engine still maps to `app_terminated` when process termination is already
observable; no artificial delay is added to real user focus changes.

Evidence:

- red standalone tool absent from the catalog:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-20T14-15-22-890Z/summary.json`;
- focused catalog, three report modes and both foreground exit contracts: pass:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-20T14-55-03-255Z/summary.json`;
- exact-source post-split standalone blocker gate: pass:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-20T15-13-14-759Z/summary.json`;
- exact 32-suite matrix: 30/32 pass; only the known cumulative key-window startup and drag-corner
  fixture cases missed:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-20T14-58-12-805Z/summary.json`;
- isolated key-window and drag retries: pass:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-20T15-07-38-535Z/summary.json`.

## Foreign-window baselines and persistence

RM-024C2C1 adds a bounded per-engine `DistractionTracker`, keyed by MCP session and target pid. The
first observation records the current on-screen window IDs as its baseline. Immediately before any
observed action is consumed for dispatch, the tracker replaces that baseline from
`CGWindowListCreate`; this action-side bookkeeping copies IDs only and reads no window descriptions.
`turn_ended` removes the session's baselines and flags, and both maps have hard caps.

On an explicit observation, only IDs absent from the baseline or previously flagged are described.
At most six metadata rows are accepted: foreign owner, normal/floating layer, visible geometry at
least 60×30 points, not protected, Settings, worker-owned or a known macOS system surface. The entry
contains CoreGraphics title/geometry, owner identity, overlap and provenance, but empty `text` and
`buttons`; no foreign AX tree is read. Distractions are separate from blockers and never refuse
input. Once flagged, a window remains listed while it is on screen even after a later action makes
it part of the baseline (`flaggedEarlier:true`, `appearedAfterLastAction:false`).

The focused E2E takes a first observation, dispatches a real AX action, creates a new foreign popup,
verifies metadata-only distraction output and privacy, dispatches a second action, and verifies
persistence. Both fixtures remain inactive and the target records two actions.

Evidence:

- red missing distraction list after successful actions/popup:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-20T15-21-23-764Z/summary.json`;
- exact-source action-baseline/persistence/privacy gate: pass:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-20T16-05-34-131Z/summary.json`;
- cumulative 33-suite run: 29 suites passed before a stale guest Chromium process stalled; the
  candidate runner was stopped and the artifact is explicitly incomplete:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-20T15-35-01-898Z/exits.txt`;
- cold isolated Chromium retry: pass:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-20T15-54-46-065Z/summary.json`;
- all three suites not reached by the interrupted matrix (`rust-scroll-routing`,
  `rust-pointer-cleanup`, `rust-pointer-foreground`): pass:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-20T15-57-37-971Z/summary.json`.

## Target-owned window lookalikes

RM-024C2C2A classifies only the target's existing `ObservedElement` graph; it performs no additional
AX call. Apple-prefixed target bundles are excluded. Candidate roots are `AXWindow`s with explicit
dialog/floating subroles and no observed modal flag. Descendant traversal is capped at 400 rows,
skips every nested `AXSheet`, treats secure and input controls as leaves, keeps at most eight static
texts and twelve titled buttons, and requires both a button and a word-bounded system-identity claim.

The resulting `in_app_window` distraction carries the matched CoreGraphics window id, bounded text,
button element IDs from the same observation, overlap/provenance, `systemLookalike:true` and a warning
that real system prompts come from macOS processes. It never changes blocker state or action policy.
The fixture's normal sheet deliberately contains “System Settings” wording and a secure field but is
not flagged; a command-created borderless `AXDialog` claiming “System Security Alert / Your Mac is
infected” is flagged with only its `Scan Now` button. An otherwise identical Apple-prefixed control
app is never labeled an in-app lookalike.

Evidence:

- red target-owned dialog absent (only the Apple control's metadata-only foreign window appeared):
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-20T16-11-59-225Z/summary.json`;
- focused target/Apple-control/sheet/privacy gate: pass:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-20T16-18-08-735Z/summary.json`;
- expanded 34-suite matrix: 31/34 pass; three unrelated drag/scroll fixture cases missed under load:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-20T16-20-40-005Z/summary.json`;
- isolated drag retries: pass; warm scroll retry missed its fixture mode command:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-20T16-30-08-753Z/summary.json`;
- clean isolated scroll retry after terminating one validated orphaned Tart boot process: pass:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-20T16-41-18-368Z/summary.json`.

## AXWebArea overlay lookalikes

RM-024C2C2B performs one bottom-up aggregation over the existing observation graph beneath each
`AXWebArea`; it makes no new AX call. Traversal is capped at 3,000 descendants. Each row contributes
at most 600 characters and eight button IDs; secure and input roles contribute neither their own
value nor descendants. Candidate roles are bounded layout/container roles with positive geometry,
at least one button, a word-bounded system claim and area below 70% of the web page.

All matching container ancestors are removed, leaving only the smallest qualifying overlay. The
result is `in_content_overlay` with the container `elementId`, its valid button element IDs, bounded
text/geometry and `systemLookalike:true`; the whole `AXWebArea` never appears. It remains distraction
context only and cannot block or authorize an action beyond the IDs already present in the same
observation.

The AppKit fixture exposes an explicit AXWebArea with nested outer/inner groups. Both aggregate the
same “macOS System Security Alert” label and `Install Update` button, while an input contains a
sentinel value. Acceptance requires exactly the inner AXGroup, one valid button ID, no page/outer
entry, no sentinel in the distraction payload and unchanged foreground.

Evidence:

- red readable AXWebArea with zero overlay entries:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-20T16-47-45-363Z/summary.json`;
- focused smallest-container/ID/privacy gate: pass:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-20T16-58-57-877Z/summary.json`;
- expanded 35-suite matrix: 32/35 pass; known cumulative key-window/drag/pointer fixtures missed:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-20T17-02-02-743Z/summary.json`;
- isolated key-window, drag and pointer retries: pass:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-20T17-12-30-191Z/summary.json`.
