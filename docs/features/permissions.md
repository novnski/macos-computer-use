# Permission identity, pasteboard privacy and capability report

This feature makes every privileged clipboard read happen under the macOS Computer Use Worker
identity, reports the macOS 15.4+ *Paste from Other Apps* setting, reports Screen
Recording status passively without misreading a Remote Desktop-only grant, and exposes a
capability registry so an agent knows what this Mac supports before it starts a task.

## Failure modes (written before implementation)

### Clipboard identity (R1)

1. **Wrong identity.** A helper spawned by Node or by Chrome's native host is charged to
   that host (Claude, Codex, Terminal, Chrome), so pasteboard prompts name the wrong app
   and repeat per host. Browser clipboard requests must run inside the worker identity.
2. **No silent fallback.** An older worker without the clipboard method answers
   `unknown_method`. Report it; never fall back to spawning a helper from Node.
3. **Oversized request.** Requests stay bounded at 24 MiB on both sides. The worker keeps
   the 1 MB line limit for every other method.
4. **Hung pasteboard.** A source app's lazy data provider or a macOS paste alert can
   block a read. That must not freeze the worker's main thread for other clients. A
   short-lived child process of the worker does the clipboard work, under a deadline.
5. **Timeout or crash.** A killed or crashed child reports that *a write may have
   completed; read before retrying*. Nothing is replayed.
6. **Denied access.** When Paste from Other Apps is *Deny*, programmatic reads return
   nothing. `readText` must not report an empty clipboard, and `read` must not report an
   unreadable representation. Both fail with `clipboard_access_denied`.
7. **Ask mode.** A read may raise the macOS alert and outlast the deadline. The timeout
   explains that macOS may be asking about pasting from other apps.
8. **Write after clear.** A failed write after clearing keeps the existing message that
   the previous value may be lost.
9. **Pause or Stop between authorize and dispatch.** The native host still refuses before
   dispatch (unchanged).
10. **Large response.** Encoded output above 12 MiB is refused, never truncated.
11. **Caller disconnects mid-request.** The child finishes or hits its deadline. The
    request is not retried.
12. **Test-only stdio worker.** A worker spawned with `--stdio` is charged to its
    spawner. This is documented and not used by the browser host.

### Paste from Other Apps (R2)

13. **macOS before 15.4.** There is no API and no setting. The row is omitted, and status
    is `not_applicable`.
14. **`default`.** The worker has never triggered an alert, so System Settings does not
    list it. The row must not claim a grant.
15. **`ask`.** Every programmatic read can alert. The row warns.
16. **`always_deny`.** The paste lease fails before reading any content, with
    `clipboard_access_denied`. The clipboard is unchanged and nothing is pasted.
17. **Unknown future raw value.** Reported as `unknown` with the raw value, never treated
    as allowed.
18. **Settings link does not open.** The row shows the manual path.
19. **Status reads content.** Status reads only `accessBehavior` and pasteboard types,
    never data, so checking status cannot raise the alert.
20. **Unneeded lease reads.** An empty clipboard needs no reads. Item and type limits are
    checked from type information before any data is read.
21. **Preview touches live state.** The setup preview injects pasteboard and window-title
    readers.

### Remote Desktop and passive screen status

22. **Remote Desktop-only grant.** `CGPreflightScreenCaptureAccess()` can return false
    when only the Remote Desktop pane allows the app (forum report). Status must not
    report a definite denial when passive evidence says otherwise.
23. **Probing.** Status reads must not call ScreenCaptureKit or CG capture, because a
    capture can raise the monthly "bypass the system private window picker" alert. The
    explicit `recheckScreenCapture` option keeps its existing bounded single check.
24. **Inconclusive evidence.** With no titled windows from other apps on screen, window
    titles prove nothing. The result is `indeterminate`.
25. **Inference.** Window-title visibility is inferred, not an API answer. It is labelled
    `inferred`, and capture stays gated on the real preflight.
26. **macOS 14.** There is no Remote Desktop pane, so `remoteDesktopPane: false`.

### Capability report

27. **Missing private symbol.** `available: false`. Private symbols are only checked for
    presence; the report never calls them.
28. **No loading.** Lookups use only images the worker has already loaded
    (`dlopen(nil)`, `NSClassFromString`). The report loads no new framework.
29. **Older OS.** A public API on an older macOS is `available: false` with its `since`
    version.
30. **Rosetta.** Reported as `translated: true`.
31. **Cost and side effects.** The report is computed once per worker process and has no
    side effects.
32. **Old worker in `getState()`.** An older worker without the method adds an error to
    `getState().errors`. Apps and browsers are still returned.

### Screen Recording confirmation must stick

33. **The asker exits before the answer.** replayd keys capture approvals by canonical
    bundle ID and logs `user acknowledgement refused` when the process that raised the
    monthly "bypass the system private window picker" confirmation exits first. The user's
    Allow is then lost. Causes include test teardown (`shutdown_if_idle`, SIGKILL), workers
    on private sockets, stdio workers killed on server close, and build-replacement
    restarts.
34. **Endless lingering.** Keeping the worker alive is bounded: 5 minutes after the last
    refused capture. New work cancels a deferred idle exit, because the worker is needed
    again.
35. **Probing to learn the answer.** The worker must not run repeated captures to learn the
    answer, because each capture could raise the alert again. It reads only recorded
    outcomes, and the next real capture records the answer.
36. **Mid-request kills.** A timed-out or mid-request worker is still stopped at once, as
    before. Only idle and graceful exits wait.
36a. **A confirmation that does not refuse.** On macOS 15, ScreenCaptureKit keeps capturing
    while the confirmation is unanswered, so no outcome is a refusal: setup said Ready, the
    keep-alive never engaged and the Allow was lost when the worker exited first. Every
    benchmark episode cloned from an unanswered base showed the alert (docs/BENCHMARK-2026-10-17.md).
    The worker therefore also looks for the alert itself, reading only window owners and the
    static text of protected system UI, never acting on it, and only around a process's first
    capture and while the alert is up, so no capture is spent learning the answer.

### Mandatory feedback

37. **Acting without the menu-bar indicator.** Any non-passive method, including methods
    other branches add later and calls to test workers on private sockets, must run
    inside `feedback.begin` and `finish`.
38. **Duplicate or misleading rows.** The outer frame uses the exact target app when it is
    known up front, so it shares the inner frame's row. Methods whose target is unknown
    before dispatch and that open their own frame (for example `start_app` for an app that
    is not running yet) are not double-wrapped.
39. **Stop sticks to a long-lived connection.** The browser host's clipboard connection
    ends its turn after each request. A per-app Stop is enforced per task by the host and
    must not block later tasks.
40. **Hidden status item.** On a display with a camera housing, status items that do not
    fit to its right are hidden without any API signal. On macOS 26+, the user can also
    turn an app's menu-bar item off. The worker infers this from geometry and window
    occlusion and shows the agent cursor on the target window as a fallback cue.
41. **Pause.** While paused, every non-passive method is refused (`operator_paused`),
    including the clipboard. Pause takes effect before its own cleanup runs, and it answers
    before lock contention: a paused request never reports `action_busy`, whatever holds input.

## Behavior

### Screen Recording confirmation keep-alive

The Rust migration has a separate [passive confirmation evidence contract](rust-capture-confirmation.md)
through `mcu_rust_permissions`: raw grants, visible/absent/indeterminate prompt evidence, a
restart marker, and always-unverified user choice. The keep-alive behavior below belongs to the
existing Swift worker; a Rust process restart does not claim that macOS preserved the user's answer.

The Rust engine keeps the asking process differently: while a confirmation is unresolved (a
refused capture, or the prompt seen on screen) it refuses `shutdown_if_idle` instead of deferring
the exit. `macos_permissions.consentKeepAlive` reports `pending` from that same evidence,
`windowSeconds: 300` (the passive observer's bound after a capture) and `exitDeferred: false`,
so `e2e/test-worker.ts` `waitForConsentSettled()` works against it. `bundlePath` names the
application bundle the engine runs from.

`native/ConsentKeepAlive.swift` treats a confirmation as pending while the last
ScreenCaptureKit outcome was a refusal and it happened less than 5 minutes ago, or while the
confirmation is on screen (`screenCapture.confirmationShowing`).

`ScreenCaptureConsent` sets `confirmationShowing` when, 1, 3 or 6 seconds after a worker
process's first successful capture, a window of protected system UI (`ProtectedSystemUI`)
has static text naming this worker. It then checks every 2 seconds, and only while the alert
stays up. Setup holds the Screen Recording step while it shows ("Choose Allow in its prompt"),
and raises the confirmation itself as soon as Screen Recording turns on, so users meet it in
setup rather than at the agent's first capture. Verified on a fresh macOS 15.6.1 guest: the
first capture reported `confirmationShowing: true` with the keep-alive pending within 2 s,
Allow cleared both, and after a reboot a capture raised nothing. macOS still asks about once a
month; only Apple's managed `com.apple.developer.persistent-content-capture` entitlement
removes that.

While pending:

- `shutdown_if_idle` replies `{stopping: true, deferred: "screen_recording_consent_pending",
  exitBy}` and exits once the window passes. A new non-passive request cancels that exit.
- A stdio worker whose stdin closes waits the same way.
- `NativeWorker.close()` on an idle stdio connection now closes stdin instead of sending
  SIGKILL, with an unref'd 330-second fallback kill. Timeouts and mid-request closes still
  stop the worker at once.
- `macos_permissions.consentKeepAlive` reports `pending`, `settlesAt` and `exitDeferred`.
- `e2e/test-worker.ts` provides `waitForConsentSettled()`. `e2e/paste.ts` uses it before its
  deliberate worker SIGKILL.

### Screen Recording granted while the worker runs

A grant made in System Settings after the worker started reads false in that process until it
restarts. A child of the worker (`--screen-access-probe`) reads the stored grant; while setup
shows Screen Recording off it asks one every 2 s and reopens setup's worker by itself once
nothing is in flight; a refused capture answers `screen_recording_restart_required` and the
worker restarts when idle; `macos_permissions.screenRecordingPendingRestart` says which.
"Turn On…" also queries ScreenCaptureKit so the worker appears in the list. Details and what is
not verified yet: [tool loop](tool-loop.md), section 8.

### Mandatory feedback

`Worker.handle()` (`native/MandatoryFeedback.swift`) wraps `dispatch()`, the existing
method switch.

- **Passive methods (no wrapper):** `permissions`, `capabilities`, `feedback`,
  `shutdown_if_idle`, `turn_ended`, `list_apps`, `request_permissions`.
- **Methods that open their own frame before acting** are not wrapped again: `observe`,
  `observe_with_screenshot`, `act`, `screenshot`, `browser_activity`, `activate_app`,
  `start_app`, `menu`, `blockers`, `read_text`. The focus guard from main classifies a
  frame's operation as a read or an action. An outer frame would turn their reads into
  actions and add duplicate rows.
- **Every other method** runs inside a frame whose operation is the method name. This
  includes `clipboard`, the system UI listings, `agent_desk`, `focus_guard` and any method
  added later. The frame names the resolved `app` or the app of the observation an action
  uses, and falls back to "macOS Computer Use". Clipboard frames are named "Clipboard for
  <browser>" and carry no app pid, because the clipboard is not an action on the browser.
- **Known gaps:**
  - `start_app` for an app that is not running launches it a few milliseconds before its own
    frame begins.
  - `act` reads its target element before its frame begins.
- `feedback.statusItem` reports where the status item is:
  - `requestedVisible`, `windowOnScreen` and `occlusionVisible`
  - for each notched display, `hiddenBehindCameraHousing` (the item's distance from the
    right edge compared with the space right of the camera housing)
  - `likelyHidden`
- When `likelyHidden` is true and the target has an on-screen window, the agent cursor is
  moved onto that window as the visible cue.

**Finding (2026-10-16, this Mac):**

- The worker's item sat 680 pt from the right edge. The built-in display had 771.5 pt to the
  right of its camera housing, so it was visible (`likelyHidden: false`).
- Only about 90 pt of margin remained. A few more menu extras would push the item behind the
  housing, where macOS hides it silently.
- The external display has no housing. Whether the item was visible there was not inspected.

### Clipboard requests (`tab.clipboard.*`)

`src/clipboard.ts` sends the existing request object to the worker's `clipboard` method
on its own worker connection. The worker re-executes its signed binary with
`--clipboard-child`. Its responsible process is therefore the LaunchServices-launched
worker, not the MCP host or Chrome. The child runs the shared `native/ClipboardCore.swift`
code and returns one JSON reply. The worker kills the child after 5 seconds and reports
`clipboard_timeout`. The TypeScript side has a 10-second backstop with the same wording.
The worker reply includes `identity` (`workerPid`, `childPid`, `responsiblePid`,
`bundleId`) as evidence. `responsiblePid` comes from a presence-checked private symbol
and is `null` when that symbol is unavailable.

`dist/clipboard-bridge` is still built from the same shared code. The paste E2E uses it to
inspect the clipboard independently. The server no longer spawns it.

### Paste from Other Apps

| macOS | Status (`macos_permissions.pasteboard`) | Setup row | Lease |
| --- | --- | --- | --- |
| 14.2–15.3 | `not_applicable` | omitted | unchanged |
| 15.4+ | `default`, `ask`, `always_allow`, `always_deny`, `unknown` | optional row with live status, *Open Settings* (`Privacy_Pasteboard`) | type-only checks first; `always_deny` refuses before reading |

On this Mac (macOS 27.0.1), a never-launched ad-hoc identity read `accessBehavior` raw
value 2 (`always_allow`). That suggests enforcement is off by default here. Whether it is
on by default elsewhere is unverified.

The AppKit `detect…` methods detect patterns (URLs, numbers and similar) and metadata in
the first item. They do not list types. The lease therefore uses the no-alert type APIs
(`types`, `pasteboardItems[].types`) for everything it can decide without data.

### Screen access (passive)

`macos_permissions.screenAccess` combines:

- `screenRecordingGrant`: the raw `CGPreflightScreenCaptureAccess()`
- `windowTitles`: `visible`, `hidden` or `indeterminate`, from `CGWindowListCopyWindowInfo`
  metadata of other apps' layer-0 windows
- `remoteDesktopPane`: whether macOS 15+ has the separate pane
- `state`:
  - `granted` when preflight is true
  - `possibly_remote_desktop` when preflight is false, titles are visible and the OS is 15+
  - `missing` when preflight is false and titles are hidden
  - `unknown` when preflight is false and the evidence is indeterminate

None of these values triggers a capture. Capture remains gated on the preflight. On this
Mac, an app without a Screen Recording grant saw 0 of 11 titles; the worker, which has
the grant, saw them.

### Capabilities

`native/Capabilities.swift` holds one registry. Each entry is one line
(`.privateSymbol`, `.privateClasses` or `.publicAPI`). To add a capability, append a line.
The worker's `capabilities` method returns:

- `schema`
- `os` (`version` and `build`)
- `arch` and `translated`
- `entries` (keyed by id)
- the `available` and `unavailable` id lists

`macos_permissions` includes the full report. `cua.getState()` includes a summary:
`os`, `arch`, `translated`, `available` and `unavailable`.

## Verification

Run `bun e2e/permissions.ts` (or `bun run e2e:permissions`) under the shared E2E lock after
`bun run build`. The suite is background only and runs through real processes:

- an MCP client and this checkout's server
- the staged test worker on a private daemon socket, launched by LaunchServices
- the worker's `clipboard` method, called directly
- an ungranted fixture app (`dev.novnski.macos-computer-use.fixture.permissions`), launched both
  with `open -g` and by direct spawn

It checks:

- the shape of `macos_permissions` and the `cua.getState()` summary
- capability presence against an independent probe
- that status reads run no capture check
- the clipboard identity (`responsiblePid` equals the worker's pid)
- typed, 2 MiB, invalid and over-limit clipboard requests, and the 1 MB limit for other methods
- that the frontmost app is unchanged

It restores the clipboard only while its own content is still there. Results go to
`artifacts/permissions-<time>/result.json`.

`bun run e2e:surfaces` checks the browser `tab.clipboard` round trip through this checkout's
native host and worker. It asserts that the worker served those requests under its own
responsibility.

Not verified:

- the Deny path, which would need a change in System Settings
- macOS 14.2 to 15.3, where the row is omitted and status is `not_applicable`
- a real Remote Desktop-only grant
- Intel

Verified only on this Mac: macOS 27.0.1, Apple M3 Max, arm64.
