# Rust app menus

Status: RM-044 menu slice implemented and VM-gated; broader RM-044 completion remains open.
This is a migration tool, not the production-schema or full RM-044 completion gate.

`mcu_rust_menu` lists an app's native AX menu tree or invokes one enabled leaf by its literal
title path. It uses the Rust engine both in migration-probe mode and across the connected app
socket. It never calls the Swift worker or sends a keyboard shortcut as a fallback.

## Tool contract

```json
{ "action": "list", "app": "TextEdit", "menu": "Format", "depth": 6, "limit": 200 }
```

`menu` is an optional exact top-level title. `depth` is 1–6, counting the top-level item as the
first level; `limit` is 1–2000. Defaults are six levels and 200 rows. The response contains the
resolved `app`, `background`, `truncated`, and `items`. Each item carries `path`, `title`, zero-based
`depth`, `enabled`, optional `shortcut`, `checked`, and `hasSubmenu`. Separators are omitted.
The enabled state is the app's state while read, without opening the menu or activating the app.
Supported shortcut metadata includes modifiers, ordinary keys, navigation keys and title-encoded
chords. Unsupported shortcut encodings are not an action-delivery route.

```json
{ "action": "invoke", "app": "TextEdit", "path": ["Format", "Font", "Bold"] }
```

An invoke needs 1–8 nonempty segments of at most 300 Unicode scalar values each. Titles must
match exactly, including capitalization, Unicode ellipses and title-encoded shortcut suffixes.
`Chord Command [⌘K ⌘J]` is not selected by `Chord Command`. Duplicate exact siblings refuse with
`ambiguous_menu_item`, including exposed alternate items. There is no index, substring, fuzzy,
modifier-dependent alternate, command-id, separator-delimited string, or current-observation mode.
List-only arguments on invoke, and `path` on list, are invalid input.

The engine reads the path twice and compares the menu bar, submenus, every retained ancestor and
final AX item using public `CFEqual` semantics before one `AXPress`. Every path item must still
be enabled; an enabled child of a disabled submenu is not an invocable command.
Missing paths, disabled leaves, submenu endpoints, changed identities, incomplete sibling reads
and exhausted lookup budgets refuse before dispatch. This reduces stale-target races; AX does
not provide an atomic compare-and-press operation. An AXPress failure is
`accessibility_action_outcome_unknown`, because the app may have received it. Observe again;
never replay it automatically.

This comparison detects a changed public AX identity, not every replacement of an app-side
`NSMenuItem`. AppKit can preserve the AX representation when an equivalent wrapper reuses the
same submenu and command. Such replacement without a distinct observable command generation is
indistinguishable to this guard and is permitted when the exact path remains unique and enabled.
Client-side CF pointer addresses are not remote object generations: separate local references can
compare equal. `AXIdentifier` is optional and app-supplied, not a universal replacement counter.
The SDK's `AXUIElement.h` explicitly supports `CFEqual` and documents distinct equal accessibility
objects in `AXUIElementSetMessagingTimeout`; `NSAccessibilityProtocols.h` declares the identifier
nullable. The product retains equality, path, duplicate, enablement and deadline checks together.

A successful invoke returns the existing action envelope with `dispatched: true`,
`action: "AXMenuItemPress"`, `keyRoute.route: "menu"`, and `keyRoute.menuPath`. Its successor
observation/effect obeys the existing [action-successor contract](rust-action-successors.md).
A post-read failure cannot turn a delivered command into an undispatched action or a safe retry.
No input observation is required or consumed: fresh menu reads establish the app-wide intent.

## Guards and bounds

Both operations check app-owned pause/stop and block policy. Invoke rechecks them during
preparation and before dispatch. Both read the per-app intervention monitor; a read that started
or ended in the quiet period cannot acknowledge interference. Invoke validates the fresh token
throughout revalidation. It registers with the existing focus guard, so a command that activates
its app is subject to the same causal focus restoration as an app-wide menu shortcut.

Security/authentication processes and the worker refuse through normal target policy. System UI
surfaces are outside this tool. The first AppKit menu-bar child (Apple) is always omitted,
independent of localization. All submenus in the application menu, including localized Services,
are omitted and cannot be invoked. This deliberately restricts other application-menu submenus
until a semantic, localization-independent Services discriminator has its own fixture coverage.
Top-level app menus outside AppKit's standard Apple-first layout are unsupported.

Each traversal has a two-second deadline and a 3000-item budget; strict AX reads request at most the
remaining deadline and do not retry. AX can overrun that requested timeout, so listing, preparation
and revalidation run in passive workers behind a caller-owned channel deadline. Between waits of
at most 25 ms, the caller checks cancellation, operator state and intervention, and discards late
replies. Workers can only read and retain identities: they cannot press a menu, consume observation
authority or publish a successor. The existing four-reader permit pool caps outstanding passive
workers. Only the caller may consume the prepared command and issue its single `AXPress`, after an
in-deadline revalidation and final guard check. The mutating AXPress stays synchronous on the caller;
it is never detached or replayed. Listing returns `truncated: true` when its row/depth/item/time
bound stops enumeration between reads inside the caller's wall. A failed or timed-out in-progress
AX read returns `menu_search_incomplete`. Titles over 300 scalars are omitted with truncation rather than offered
as a path that could invoke a different item. Required role and child reads fail closed.

Child enumeration asks AX for its count and copies at most 3001 references with
`AXUIElementCopyAttributeValues`, preserving the overflow sentinel without fetching the full
`AXChildren` array. The count is checked again after the range read; a changed count, short range
or non-element entry refuses with `menu_search_incomplete`. This bounds the client's requested
array payload; an application may still implement its count/range callbacks inefficiently, which
remains behind the existing caller deadline. Shortcut characters are checked as native CFStrings
before conversion: an empty value or one Unicode scalar is accepted, including a surrogate pair.
Oversized/multiple-scalar values and unsupported control characters omit `shortcut` instead of
expanding the response. Named navigation metadata and bounded title-encoded chords remain supported.

## Repeatable VM verification

Failure cases for the follow-up (written before implementation): a disabled ancestor must block an
otherwise enabled leaf; an AX read stalled during listing or either invoke pass must return before
the stall ends; cancellation during the second invoke pass must free the caller promptly; a late
reply must never dispatch; replacing the ancestor together with its submenu and leaf command must
invalidate the prepared AX chain; and menu tracking must never begin, even if it would have ended
before the last fixture snapshot.

The integration gate should run:

```sh
"$HOME/Library/Application Support/macos-computer-use/e2e-lock.sh" \
  bun scripts/vm-e2e.ts run mcu-macos-27 rust-menus rust-foundation rust-key-routing
```

`rust-menus` refuses to run unless both the VM environment flag and hypervisor probe agree.
It builds the native `AXActionsFixture.swift` with opt-in duplicate, checked, localized Services
and activating commands, then drives the real MCP server and app-owned socket engine. Coverage
includes bounded background listing, nested/chord invocation, one command per dispatch, exact
title and duplicate refusals, disabled/submenu/protected refusals, disabled ancestors and enablement
changes, ancestor replacement with a new submenu and new leaf at the same path/action, real AX
stalls in all three read phases, engine-confirmed cancellation during revalidation, no late
dispatch, pause/stop, external input quiet
periods, telemetry content exclusion, and restoration after a command activates the app. A second
real MCP process proves protected-process refusal for both operations. The existing fixture retains
its default menu.

The opt-in activating command starts `/usr/bin/open -b <fixture bundle ID>` from its native
handler. It omits `-n`, requesting LaunchServices activation of the already-running fixture.
This avoids relying on `activate(ignoringOtherApps:)`: the ignore flag has no effect on macOS 14
and later. The default/legacy fixture keeps its existing behavior. No product activation hook
or permission request is involved.

Native state separately records request count/time, the `open` exit status/error, and the
fixture's `NSApplication.didBecomeActiveNotification` count/time. A successful request does not
prove activation; E2E requires a fresh native notification from the same fixture PID, then the
product's `target_self_activated` restoration event and the original foreground PID. Notification
evidence survives a quick focus restoration even when the next timer snapshot is inactive.
`result.json` retains before/after native state and focus-guard evidence, including partial
receipts if activation fails. The canonical VM gate observes the request, native activation and
focus restoration on the same fixture PID.

The replacement probe retains the retired tree until the mode resets so preparation can finish
reading it; revalidation must distinguish the newly allocated command tree. Later disable/normal
probes target the replacement's new `MenuProbeItem`. Replacing only an equivalent ancestor wrapper
while reusing the same submenu/leaf is not evidence of a distinguishable public AX identity change.

Resource probes expose a logical 100,000-child native menu and record AX count/range/full-array
callbacks. The suite requires bounded range requests, no full-array fetch, and count-change refusal.
Real shortcut callbacks supply oversized, multiple-scalar and control values plus a valid supplementary
Unicode character; the result must stay below the fixture's byte bound and omit malformed metadata.
These callbacks and their state exist only in the opt-in menu fixture.

Artifacts are `artifacts/rust-menus-<stamp>/menu-list.json`, `result.json`, and `private/fixture.json`.
The result records arguments, menu/action responses, refusal strings, elapsed times, fixture AX fault
and invocation state, a cancellation terminal trace, host exit, socket cleanup and the original VM
foreground app. VM exchange `summary.json` and the suite log remain the run verdict. The canonical
pass is `mcu-macos-27b/out/2026-10-21T16-38-38-485Z` (`rust-menus`, 33 seconds); the focused
evidence run is `15-19-54-919Z`. No host UI was used.
Cancellation timing is established by the real per-UID action lock becoming free before the native
callback completes, with seven admission slots still occupied. The buffered trace is verified only
after graceful host shutdown, including the exact request's cancelled terminal span and privacy
checks. Failed cleanup can leave trace evidence unverified; it does not establish a missing cancel.

Compilation and setup live inside the suite's error boundary. Catchable failures, including cleanup
failures, publish `result.json` by temporary-file rename with `failurePhase`, all cleanup errors and
known fixture/host state. Compiler stdout/stderr are retained separately when present. Cleanup keeps
attempting remaining resources after one step fails, bounds waits and reaps its owned host/fixture.
Three subprocess probes exercise an actual compiler error, an early setup failure and a cleanup
exception before any UI is launched; their failed result files and logs are retained under the suite
artifact directory. A hard kill or unwritable artifact directory may leave only partial evidence and
must never be treated as a pass.

## RM-044 work still open

Official pre-fresh recovery now includes the exact menu fixture artifact/binary shape alongside
lifecycle fixtures. Guard details, retained identity evidence and the required seeded menu-only
repeatability gate are in [fixture repeatability](rust-system-repeatability.md).

- Publish the production menu schema and compatibility surface through RM-080.
- Structured actions beyond the existing Rust allowlisted actions and these menus: richer
  control selection, scroll-to-visible and any legacy structured-action result contracts.
- System UI routing and its distinct menu-bar/Control Center/notification ownership contracts.
- Full app launch/quit/focus lifecycle parity; the combined candidate includes the separate,
  engine-socket-only, native-gated [RM-044B subset](rust-system-lifecycle.md).
- Full display/Space/window topology parity beyond that subset's active-display reads and exact
  standard-window raise/move/resize operations.
- Remaining blocker parity beyond the separately ported passive blocker reads.

Each remaining surface needs its matching native fixture VM suite and explicit authority,
privacy, cancellation and uncertain-outcome behavior. The menu slice does not mark those complete.
The combined candidate's ownership and central gate prerequisites are recorded in
[RM-044 integrated subset](rust-rm044-integration.md).
