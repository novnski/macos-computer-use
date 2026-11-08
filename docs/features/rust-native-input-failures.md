# Native input and system compatibility failure inventory

This inventory precedes implementation. Runtime verification belongs to the canonical VM
workflow; static inspection or compilation alone does not establish GUI parity.

- Window authority can expire, cross sessions, be consumed, refer to a replaced process,
  disappear, change title/frame/state/capabilities, match multiple CG rows, or outlive a
  topology change. Reject before dispatch; never retry a consumed action.
- Minimized windows must remain observable and unminimizable. Moving/raising a minimized
  window and moving/resizing a full-screen window must refuse. Unsupported or unknown AX
  state must never be silently interpreted as a successful operation.
- Full screen can switch Spaces and activate the application. Require explicit
  `allowSpaceSwitch` plus the app-owned foreground policy, preserve cancellation and
  intervention checks, and never roll back a user-authorized activation.
- Close can produce a save sheet instead of closing. Press the observed enabled close
  button once, report an unconfirmed close, and leave every prompt unanswered.
- Geometry may be nonfinite, empty, offscreen, constrained by the application, or clamped
  by a destination display. Read back the actual settled frame; never claim requested
  geometry without confirmation. Display changes invalidate authority.
- Clipboard items can contain multiple representations with colliding MIME mappings,
  invalid base64/native types, duplicate representations, unavailable data, denied read
  access, or data above aggregate/encoded bounds. Prepare every item before clearing;
  retain exact UTI round trips and never log contents.
- Clipboard mutation can partially succeed or the user can replace the clipboard. Fail
  with unknown-outcome semantics after clearing/writing; restoration must be conditional
  on ownership, and never overwrite a user change.
- Coordinates can be outside an observed window, on a minimized/off-Space window, or
  change ownership after observation. Focused targets can disappear, become secure,
  change element identity or move focus. Revalidate the exact target before consumption
  and immediately before dispatch; preserve event release and pointer restoration.
- Waits can observe ambiguous selectors, secure values, stale prefixes, truncated trees,
  missing or created windows, focus changes, transient states, an unresponsive app,
  cancellation, user intervention, and expired deadlines. Never dispatch input from a
  wait, infer absence from incomplete reads, or issue authority from a late reply.

Required VM coverage: existing `native-actions`, `topology`, `transfers`, `waits`,
`rust-key-routing`, `rust-key-window-lease`, `rust-system-lifecycle`,
`rust-system-category-policy`, `rust-system-menu-integration`, `rust-js-input-wait`, plus
the native compatibility E2E added with this implementation. Every run must retain the
canonical session report and scenario results.

## Compatibility boundary

`CompatibilityAction` retains explicit observed target authority. Normal point/path input is in
global AX points, as reported by observed element frames. A standalone screenshot authority takes
returned-image pixels; the retained perception lookup validates the entire drag path against
masked regions. Dispatch binds the exact AX window ID to the observed Quartz window, validates both
frames independently, and translates the measured origins exactly once. No nearest-window match
or fabricated AX element ID authorizes a coordinate action.

`CompatibilityWait` retains initial AX/window/focus/value baselines and an actual AXObserver and
Workspace notification queue. Edge conditions latch; level conditions still require complete fresh
reads. There are at most four observer threads and 256 queued events per wait. Late passive reads
cannot insert observations. `prepare_compatibility_wait` / `finish_compatibility_wait` let actions
and workflows arm an expectation before dispatch without consuming their existing observation.

Every clipboard read/write runs in a short-lived signed child with bounded nonblocking IPC and a
five-second watchdog. Rich paste uses a separate owner that keeps original representations in
memory, restores on parent EOF, and preserves a newer clipboard writer. Its watchdog is ten seconds
after publication. HTML and Markdown paste verification requires a real rich editor effect and
conditional restoration; no retry follows uncertain delivery. Clipboard identity counters record
actual completed child requests, including the real child/responsible process IDs when available.

Full-screen entry remembers the exact process/window frame and display topology. Exit consumes that
saved frame once and verifies restoration when AppKit returns a different frame. Explicit Space
switches require consent and foreground policy. Ordinary background work records the prior focused
window/Space through the shared desktop helper, reverts only within the causal window without user
input or an explicit allowance, and reports unconfirmed restoration without replaying it.

The VM-only `rust-native-compatibility` suite now declares 24 scenarios, including clipboard parent
death/new-owner preservation, actual held modifier events, rich HTML/Markdown font readback, exact
coordinate effects/replay refusal, transient prearmed window expectations, file stability, window
minimize/unminimize/close, actual guard state, and cancellation after a keydown under a requested
120-second hold. The artifact is `artifacts/rust-native-compatibility-*/summary.json`, with private
native receipts in the same run directory. These scenarios require the parent's integrated build
and canonical VM execution; static checks alone do not mark them passed.

On macOS 27 a window's CoreGraphics row can sit up to 2 pt off its Accessibility frame for a few
hundred milliseconds after the window is ordered in, narrower or wider, and then settles. A point
action on an observation taken in that moment refuses with nothing sent, so the suite observes again
until the rows agree, for at most 3 s, and reports every unsettled read as `windowSettle` in the
summary (IDs and geometry only). Its oracle stays strict: one Quartz row with the AX title and a size
under 1 pt apart, and that row's number must be the fixture's own `NSWindow` number. A bare point in
the shared frame of Twin A and Twin B, and a point naming a window that does not contain it, both
refuse with `invalid_input`. Hidden 1920x30 layer-0 rows cannot reach this check, because an
observation's `windows` list holds only rows paired with an AX window.

Window readback now includes actual subrole/modal/protection, main/focused state, visibility,
display/Space IDs, exact match strategy, and separate AX/Quartz frames. An unavailable property is
null. Public title output is capped at 1000 characters while authority retains a private full-title
fingerprint, so a changed suffix cannot reuse a stale prefix. Exact owned app panels are managed
only through independently supported native capabilities; protected system dialogs still refuse.
`NSPanel` defaults to `hidesOnDeactivate = true`, so a default panel in an inactive app is off screen
and has no `AXWindows` row. The engine correctly omits it and does not activate the app to reveal it.
The fixture's panels turn that default off, and the suite first requires the fixture's own `isVisible`
and `NSWindow` number, so a panel the fixture never showed is not mistaken for a missing engine row.

Window results retain before/after, actual foreground PIDs, native order/main/focus observations,
matched/settled/closed/sheet state, requested display placement and saved full-screen frame
restoration. A native close that persists is unconfirmed; its save sheet is never answered. The
one-use system authority is always consumed, while genuine noops preserve ordinary AX/capture
authority. Planned writes retire ordinary app observations at the consume boundary, including
uncertain outcomes. The native panel scenarios verify both sides of this fence with actual input.

`MoveToAgentDisplay` uses the desktop actor's live placement decision with the target PID excluded
from user focus, revalidates that decision before consumption, and can select a physical second
display even when Agent Desk is disabled. It is not an Agent Desk adoption request.

## Retained app routing failures

- A cold, unreadable, incomplete, replaced-process or evicted classifier must never silently become
  AppKit. Passive reads warm a bounded process-start cache; input reads only that cache and kernel
  process metadata. Bundle directory/file reads run on two passive workers, with 32 queued jobs and
  at most 512 cached process identities. An unresolved classification refuses before dispatch.
- LibreOffice's VCL backend can use the hardware pointer instead of event coordinates. Background
  pointer events must refuse; an observed enabled AXPress or settable text/cell focus can use its
  actual Accessibility operation. A foreground pointer lease retains the normal pointer restoration
  and cancellation owners. Do not infer real VCL correctness from a fake framework marker fixture.
- A client that cancels a foreground action sees its rejection at once, yet the engine owns input
  until the button is released and the user's app, window and Space are back. A new action in that
  time is refused with `action_busy`, sends nothing and keeps its observation. Operator status
  shows the end: `focusGuard.targets[].inFlight` returns to 0.
- A foreground target can exit during a hold. macOS then gives the foreground to an app of its
  choosing, or briefly to none, so a third app in front is the user's choice only if input arrived.
  With no hardware input since the lease's baseline, the lease restores the user's app, window and
  Space. With input, or with no baseline, it leaves focus where it is.
- GTK can route a covered-window coordinate to a different window of the same app. Check the live
  ordered owned window list before dispatch and after consumption, including every drag segment.
  Require an explicit raise and fresh observation; do not quietly raise inside a click or report a
  successful action to the wrong window.
- macOS 14 AppKit table/outline rows can ignore a background mouse click. The retained fallback
  sets the exact hit row through AXSelectedRows once, confirms that row, and never follows an
  uncertain write with a pointer retry. macOS 15+ stays on its measured pointer path.
- Background Chromium drag remains guarded until real drag effects, no activation, and unchanged
  hardware-pointer state have passed the canonical VM E2E. Dispatch alone is insufficient evidence.
- A modifier-only key (`shift`, `cmd+shift`) is valid only as a hold (`durationMs > 0`), as in the
  legacy worker. A tap still refuses `unsupported_key`, since a bare modifier tap has no target
  effect. A hold posts only FlagsChanged down/up, with no character key. It can fail by
  latching a modifier, which the release guard still releases on every exit. It can also fail by
  being dropped, so the fixture records flag events. External input during the hold stops it with
  `user_interaction_active`. Covered by `intervention` (60 ms and 5 s Shift holds).
- A formatted paste is verified only when the focused control changes from the observed look and
  then stays unchanged for 400 ms within 5 seconds, as in the legacy worker. The shortcut has
  already been sent, so every failure has an `unknown` outcome and means observe, never replay:
  - no change: `paste_not_confirmed`;
  - still changing at the deadline: `paste_ui_not_settled`;
  - another writer replaced the clipboard, or its owner ended: `paste_clipboard_lost`, and the new
    clipboard is kept.

  The result lists `providedTypes`, the pasteboard types offered, never their contents. Covered by
  `paste`'s normal, delayed, watcher-only, drip and concurrent-owner rows.
- Action refresh cannot recover from user intervention. Each explicit observation records the
  app's intervention generation for that session; a read taken during or after input records it
  as unacknowledged. `macos_activate_app` on an app the session observed is refused with
  `user_interaction_active` during the quiet period, then `user_intervention_requires_observation`,
  until that session observes the app again. Its own internal read never acknowledges. A
  session that never observed the app is unaffected. `macos_feedback.interventionMonitors` lists
  the session's acknowledgements, and `turn_ended` and session close release them. Covered by
  `intervention`.
- Visual and coordinate authority across sessions. These failure modes were written before the
  change:
  - A peer's newer capture of the same window wins while the owner's batch holds an OCR read,
    and the owner's next text or mark step still clicks with the older pixels.
  - A capture-ID point or capture-path drag is dispatched from an older capture after any
    session captured that window again.
  - A capture of a different window of the same app, or a plain AX read with no capture,
    revokes visual authority it does not supersede.
  - The strict rule leaks into AX element targets and breaks per-session AX authority
    (`intervention`, `rust-intervention`).

  Rule: the newest live capture of an app window, from any session (OCR and marks reads
  included), supersedes older visual authority for that window. A text, mark, capture-point or
  capture-path target from a superseded capture refuses with `stale_observation`, and a batch stops
  there with nothing further dispatched. A batch's visual step re-reads the window from its source.
  If any capture of that window completed while the re-read ran, the competing capture is the newest:
  the batch retires its own read, keeps the winner's look, and stops with `stale_observation`. AX element targets keep per-session look replacement,
  because dispatch revalidates them by identity. Covered by `batch` (visual source race, peer and
  same-owner variants).

## Background coordinate input inside an attached sheet

Failure modes, written before the implementation (W5, 2026-11-08):

1. A point inside a sheet is posted to the parent window's number. AppKit hands a window-routed
   event to the window it names; a parent with an attached sheet drops it, so the click reports
   `dispatched` and nothing happens (`blockers` case 03: the sheet's button never answered).
2. The redirect reaches the wrong window: another app's window, another window of this app, or a
   sheet that already closed. Only an `AXSheet` child of the authorized AX window qualifies, and
   only through an on-screen layer-0 CoreGraphics row owned by the same pid whose bounds match the
   sheet's frame within 2 pt.
3. The point is inside a sheet but its CoreGraphics row is missing, ambiguous or still sliding in.
   Posting to the parent would be dropped again, so refuse with nothing sent
   (`pointer_window_unavailable`) and observe again.
4. The window-local location stays relative to the parent. It must be relative to the sheet.
5. The sheet closes or moves between preparation and dispatch. The existing revalidation reruns
   the same preparation and refuses `coordinate_window_changed` instead of posting to a window
   number that no longer exists.
6. A point outside every sheet, an unreadable child list, and foreground-lease delivery (the real
   cursor, hit-tested by the WindowServer) keep their existing routing. The child read is bounded
   by the window's 0.2 s messaging timeout. The `blocked_by_modal` gate still refuses a point in
   the blocked parent outside the sheet.
7. A focused element inside a sheet (keys with no element, such as ⌘⇧G in a file chooser) names
   the sheet, or no window for a remote panel view, so focused-target validation found no observed
   window and refused `pointer_window_unavailable`. Its owner is the AX window the sheet is
   attached to, accepted only through an `AXSheet` ancestor and then revalidated like any observed
   window. Without a sheet ancestor the refusal is unchanged.
