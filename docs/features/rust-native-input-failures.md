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

The VM-only `rust-native-compatibility` suite now declares 21 scenarios, including clipboard parent
death/new-owner preservation, actual held modifier events, rich HTML/Markdown font readback, exact
coordinate effects/replay refusal, transient prearmed window expectations, file stability, window
minimize/unminimize/close, actual guard state, and cancellation after a keydown under a requested
120-second hold. The artifact is `artifacts/rust-native-compatibility-*/summary.json`, with private
native receipts in the same run directory. These scenarios require the parent's integrated build
and canonical VM execution; static checks alone do not mark them passed.
