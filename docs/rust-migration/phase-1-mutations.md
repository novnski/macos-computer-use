# Phase 1 guarded native mutations and policy (2026-10-19)

This continues the [Phase 1 foundation evidence](phase-1-foundation.md) and the governing
[Rust migration contract](../RUST-MIGRATION.md).

## Guarded-mutation checkpoint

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
  or replays the consumed authority. Settling, consent, AX actions beyond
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

## Allowlisted AX-action checkpoint:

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

## Observed set-value checkpoint:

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

## Multi-window successor checkpoint:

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

## Action/selection metadata checkpoint:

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

## Selected-text mutation checkpoint:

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

## Selected-text insertion checkpoint:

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

## Traversal-budget checkpoint:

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

## Protected-target checkpoint:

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

## Explicit app-blocklist checkpoint:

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

## Category-toggle checkpoint:

- the same cached policy now reads `blockPasswordManagers`, `blockFinance` and
  `blockDeveloperTools`. Rust mirrors the exact Swift bundle lists, treats Keychain as a password
  manager, and recognizes the JetBrains prefix; no legacy grant or tier key is consulted;
- SSD VM `rust-blocklist`: PASS using the harmless Batch Fixture under the production-classified
  `com.coinbase.Coinbase` bundle ID. The same server refused an explicit app entry, observed 29
  elements after its removal, refused again when `blockFinance` appeared, then observed 30 elements
  after that toggle was removed. Every transition came through the one-second cache and the fixture
  stayed backgrounded. Evidence:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-19T17-57-50-536Z/artifacts/rust-blocklist-1792432678993/`.
- Rust now mirrors the Swift fallback to a running app bundle's `LSApplicationCategoryType` for
  finance and developer-tools blocks. The revised VM fixture uses an identifier absent from every
  built-in list and declares only `public.app-category.finance`; the exact Rust build refused it
  while `blockFinance` was set, allowed it after refresh, and kept it backgrounded. Evidence:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-19T18-25-15-481Z/summary.json`.

Browser site patterns still use the TypeScript host/extension path; they remain a gate before the
Rust server can replace the production mutation catalog.

## Intervention checkpoint:

- each Rust engine owns a bounded set of at most 64 per-app event taps. Every tap runs on its own
  Core Foundation run-loop thread, observes input routed to exactly one pid, returns events
  unchanged and ignores events whose source pid is the Rust server itself;
- every observation and action successor carries monitor availability, an opaque generation, the
  remaining 750 ms quiet period, the last source class and whether a deliberate requery is needed.
  An event during the AX read prevents that read from acknowledging the new generation;
- immediately before the one-use observation is consumed, every Rust mutation rechecks monitor
  availability, quiet time and generation in the same closure. Active outside input and a stale
  post-intervention read both refuse without dispatch or authority consumption;
- SSD VM `rust-intervention`: PASS in 9 s. A separately compiled helper posted real OS-delivered
  Control-key events to the background Batch Fixture. Rust reported `external_process`, refused
  during the quiet period, refused the same token afterward with
  `user_intervention_requires_observation`, then accepted a fresh quiet observation and dispatched
  exactly one AXPress without taking focus. Evidence:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-19T18-35-22-076Z/summary.json`;
- the first full matrix exposed an early-return hole that skipped refusal-span finalization for
  protected and user-blocked reads. After moving guarded observation behind the normal result path,
  both targeted suites passed at
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-19T18-43-54-258Z/summary.json`;
- the exact corrected binary passed all 13 Rust VM suites in 95 s total: `rust-foundation`,
  `rust-app`, every read/action/privacy/policy suite and `rust-intervention`. Evidence:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-19T18-45-09-526Z/summary.json`.

## First physical-key checkpoint:

- `mcu_rust_press_key` accepts one background non-modifier key from a small named allowlist. It
  requires a fresh Rust observation whose focused AX element still has the same identity, geometry
  and scalar state and is still focused and non-secure;
- the Rust engine constructs both private-source CGEvents before consuming authority, then performs
  the intervention-generation check and single-use consume in one closure immediately before it
  posts one down/up pair with public `CGEventPostToPid`. Chords, holds, menu equivalents,
  foreground/session delivery and typed text remain separate pending tasks;
- SSD VM `rust-key`: PASS in 7 s against a dedicated native fixture. Escape and Down-arrow each
  arrived as exactly one down/up pair while the app stayed backgrounded; an unsupported key sent
  nothing and left authority usable; replay sent nothing; the action successors remained usable,
  proving the server's own events did not invalidate intervention state; a populated secure field
  refused with no event and its value never appeared in the trace. Evidence:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-19T18-56-25-076Z/summary.json`;
- the 14-suite Rust matrix then passed all 13 behavioral suites. Its only failure was the explicit
  foundation catalog list still naming eight tools instead of the new nine, with evidence at
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-19T18-57-29-926Z/summary.json`. After updating
  that schema assertion, `rust-foundation` and `rust-key` both passed on the same product binary:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-19T19-00-44-948Z/summary.json`.

## Modifier-chord and held-key checkpoint:

- the same tool now parses up to four unique Command/Shift/Option/Control modifiers plus one
  allowlisted base key and accepts a bounded `durationMs` of at most 10 seconds. Invalid chords,
  duplicate modifiers, event-construction failures, changed focus and secure focus all refuse
  before authority is consumed;
- every down and release CGEvent is constructed before the atomic intervention/authority check.
  Modifiers go down in request order; the base key and modifiers are released in reverse order by
  an RAII guard on success or any subsequent error. A hold checks target liveness and intervention
  every 10 ms;
- outside input after dispatch returns `user_interaction_active` with explicit no-replay wording,
  retires the observation and records telemetry outcome `unknown`. The release guard runs before
  the error crosses the engine boundary. Transport cancellation and process-crash propagation stay
  tracked separately because the current standalone probe has no cancellation token;
- SSD VM `rust-key`: PASS in 9 s. Shift+Down arrived with the Shift flag, the following
  successor-authorized Escape arrived with flags zero, and a five-second Shift+Space hold was
  interrupted by OS-delivered Control input from a separate process. Rust returned in under three
  seconds, Space-up reached the fixture, replay was stale, and a fresh quiet observation delivered
  an unmodified recovery key with flags zero. Evidence:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-19T19-13-42-112Z/summary.json`;
- the exact binary passed all 14 Rust VM suites, including intervention, privacy and every earlier
  mutation path. Evidence:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-19T19-14-59-150Z/summary.json`. After a
  mechanical source split to keep every authored file below 20 KB, the rebuilt final layout passed
  `rust-foundation` and `rust-key` again:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-19T19-22-28-118Z/summary.json`.

Next: [input routing](phase-2-input-routing.md).
