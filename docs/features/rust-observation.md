# Rust observation parity

Status: RM-024 production observation parity and RM-039 adaptive action successors complete on
2026-10-21.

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

## Implicit paired observations while an app is hidden

For `macos_observe` with `includeScreenshot: true` and no `windowId`, OCR or marks, the
engine waits up to three seconds for an unhidden app and a selectable owner-bound window.
An app hidden by macOS waits even if its window is minimized. If the app remains hidden
or a completed window read still finds none, the result contains a fresh observation and
`screenshotSkipped: {code: "window_not_found", ...}` without a new image or capture ID.
Cancellation, permissions, consent, privacy and Accessibility failures keep their errors.
Public `macos_observe` is the only tool that sets `allowMissingScreenshot`, because it can
present the tree alone. The app's own `AXHidden` decides whether it is hidden.
`NSRunningApplication.isHidden` answers only when that read fails, because AppKit keeps the
property until the next turn of the main run loop and an engine host runs none. macOS 27
publishes a new window's CoreGraphics row after its AX frame, so a frame with no matching row
keeps waiting within the three seconds. A mismatch that outlasts them refuses with
`capture_privacy_incomplete`.

An explicitly selected window and standalone/direct capture retain their existing behavior.
A minimized window in an unhidden app and a window on another Space remain eligible; an
off-screen flag alone is not evidence that an app is hidden. AppKit's hidden state is
race-prone, so the engine checks it again at native capture dispatch and before publication.
Those checks do not make Accessibility and pixels an atomic system snapshot.

## Blocker and distraction context

The explicit target-owned, protected, foreign, Settings and standalone blocker contracts—and the
remaining distraction work—live in
[Rust blocker context](../rust-migration/observation-blockers.md).

## Adaptive action successors

RM-039A makes a successful `AXPress` return the first meaningful settled observation rather than a
potentially stale immediate snapshot. The engine reads immediately. If stable element IDs show a
removal, a meaningful change to an existing element, or a newly actionable element, it returns
without a fixed delay. An unchanged first read gets a 650 ms quiet window followed by 75 ms polls,
bounded by 1.3 seconds. Newly exposed title-bar close/minimize/zoom/full-screen controls alone do not
declare settlement, because macOS can publish those before the action's actual content.

Effect counts are set diffs keyed by stable element ID, not traversal-position comparisons. Results
now include `settleMs` and `settled`; only the final selected successor enters the observation store.
A later failed poll retains the last usable successor and reports `postReadError`. A failed first
read preserves the already-dispatched success with no successor authority, so the action never
becomes replayable. Other AX mutations and direct key/menu successors retain their zero-wait read;
controlled physical-input settlement is RM-039B.

The final VM artifact observed immediate changes in 35–58 ms. A fixture panel intentionally opened
600 ms after `AXPress`; the action selected a changed successor at 729 ms (842 ms call wall time),
returned its stable `Close panel` ID and used that authority to close the panel. Evidence:

- red immediate-only successor, before settlement:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-20T17-19-20-542Z/summary.json`;
- focused delayed-successor gate: pass:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-20T18-15-11-743Z/summary.json`;
- exact 35-suite matrix: 34 passed; only the known cumulative key-window fixture missed its initial
  secondary-window activation before product use:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-20T18-17-33-234Z/summary.json`;
- isolated key-window retry: pass:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-20T18-27-14-062Z/summary.json`.

## Controlled physical-action successors

RM-039B threads the request, intervention baseline and optional foreground lease through successor
reads. It checkpoints cancellation/deadline, operator state, lease state and intervention generation
before and after every AX read, at most every 25 ms during quiet waits, immediately before storing
new authority and once after insertion. A final intervention status requiring requery cannot grant
authority; a last-moment failure retires the inserted ID. All post-dispatch failures remain unknown,
consume the original observation and explicitly say to observe again without replaying the action.

Observed key, click, scroll and drag actions use the 1.3-second adaptive successor. Pointer movement,
app-menu keys and non-press AX mutations retain immediate successors. Native key/button release
finishes before settlement begins. Foreground leases stay checked during settlement and their RAII
cleanup restores user state on an error. Telemetry uses the route-neutral
`dispatched_action_outcome_unknown` label for cancellation, timeout or interruption in this shared
post-dispatch phase.

The settle predicate ignores parent `childCount` churn so a late title-bar child cannot bypass the
existing title-bar-control exclusion. Full effect classification still includes child counts and
every other stable-ID field. The focused fixture preserves a secure-redacted stable-ID row diff in
its artifact for future diagnosis.

The compact effect does not count differences that lie entirely inside the title-bar subtree,
unless the action targeted a row there. macOS 27 publishes the full-screen button's child groups
on its own schedule, so two reads of the same tree can differ there with no action between them.
Without this rule a no-op press read `changed`. Such a press now reads `no_visible_change`, or
`unknown` for an opaque target. Any difference outside the title bar, including focus or depth,
still reads `changed`, and full effect classification is unchanged.

VM proof delivered one delayed key down/up and returned `Settled: 1` after 748 ms; a delayed pointer
click returned after 690 ms with exactly one engine-sourced down/up. Cancellation during the quiet
window terminated the engine span as unknown in 87 ms with no successor authority. External input
returned `successor_interrupted`, recorded `lastSource: external_process`, refused replay, and
recovered only through a fresh observation. The pointer replay stayed event-quiet for 250 ms.

Evidence:

- focused physical successor/cancellation/intervention/no-replay gate: pass:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-20T19-29-03-943Z/summary.json`;
- exact 36-suite Rust matrix: 30 passed; the six misses were cumulative fixture-state classes after
  an interrupted legacy-catalog run (CG-window publication, foreign test-app focus, key-window
  activation and drag-corner coalescing):
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-20T19-35-26-661Z/summary.json`;
- clean-boot exact retry of all six failures: 6/6 pass:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-20T19-47-19-748Z/summary.json`.

RM-039C supersedes the earlier later-read fallback: incomplete, failed or unconfirmed reads never
grant successor authority. Its hard wall, structural-read rules, quiet confirmation and repeatable
latency evidence live in [Rust action successor safety and performance](rust-action-successors.md).
