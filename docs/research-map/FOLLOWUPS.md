# Implementation follow-ups after the feature audit

These entries supplement the frozen 220-feature ledger. They describe independent
code and live checks performed on 2026-10-16, not changes to the reference binaries.
Commands run from the repository root and produce repeatable local artifacts.

## F-PASTE: consumption, settling and clipboard ownership

Reference functions `1001c3480` (lazy provider delivery acknowledgment, D07) and
`1007058fc` (`waitForUIToSettle`, D08) establish the behaviors being addressed.
Their exact delays are not claimed. The independent implementation uses public
`NSPasteboardItemDataProvider` plus AX notifications and focused-editor state.

The signed worker re-execs `--clipboard-lease` as an independent owner. It backs up
all clipboard item representations in memory before changing anything, refuses
unreadable/oversized originals, serves promised formats lazily and reports data
requests without contents. It restores only while its change count still owns the
board, on parent EOF, completion or a ten-second watchdog. Originals never cross
the pipe, appear in command arguments, or touch disk. A worker crash is covered;
simultaneous death of both processes, logout and OS failure cannot be recovered.
The public pasteboard offers no atomic compare-and-swap against concurrent writers.

The parent requires a data request AND a change in the same focused editor, followed
by 200 ms without editor-state or supported AX-notification changes. Its two-second
deadline, Stop/intervention/cancellation and foreground checks bound the wait. A
clipboard watcher alone cannot establish success. These observations do not prove
arbitrary application semantics; callers still read back the intended result.
Errors never replay the shortcut. Plain Accessibility insertion remains separate.

Verification: `bun run build`, `bun run check`, `bun e2e/paste.ts` and the standard
native MCP suite passed. Focused evidence:
`artifacts/paste-1792145654560/result.json` (10 records) covers Markdown bold, delayed
HTML, multi-item/binary clipboard restoration, watcher-only reads, an editor that
keeps changing, concurrent clipboard replacement, client disconnect, SIGKILL of
the isolated daemon, guardian exit and fresh-daemon recovery. The earlier failed
run `paste-1792145626555` exposed a verifier read racing restoration; bounded
read-only polling now tolerates that transient unavailable representation.
Native regression evidence: `artifacts/e2e-2026-10-16T10-14-41-514Z/result.json`
(77 records). Both ran during the user's explicit quiet interval.

## F-GATEWAY: persistent sessions through per-call stdio launchers

`src/gateway.ts` supplies an opt-in stdio gateway for clients such as Executor
that start a process for each tool invocation. `session_open` returns an explicit
UUID, and every wrapped tool requires that `session_id`. A private Unix-domain
socket connects short-lived proxies to a daemon holding one persistent MCP server
per session. The socket is mode 0600 in a mode 0700 directory; there is no TCP
listener. Direct Claude configuration continues to use `dist/server.js`.

Each session has its own evaluator, computer-use service, bindings, native owner
and browser task ID. Calls serialize within a session; separate sessions proceed
independently. The gateway caps concurrent sessions at eight and expires idle
sessions after eight hours by default. Unknown, closed, crashed or expired IDs
fail. They never recreate a task or replay an uncertain action. Disconnected
queued calls are discarded before dispatch. Closing/resetting one session leaves
others available. `--status` and `--stop` inspect or stop the owned gateway daemon.

Verification: `bun e2e/gateway.ts` starts a new stdio proxy per request and covers
persistence, isolation, concurrency, reset, close, cancellation, upstream crash,
capacity, expiry and daemon restart. `bun e2e/executor.ts` goes through the real
Executor CLI for each call and overlaps two independent background browser tasks
with a native fixture task. Earlier live MCP verification also retained a binding
across three separate Executor `execute` calls. Session IDs are opaque owners,
not a sandbox against arbitrary code running as the same macOS user.

## F-CONCURRENCY-STOP: task ownership and per-app operator Stop

Reference evidence in the pinned Computer Use service:

| Selected address | Evidence read | Independent location |
| --- | --- | --- |
| `10006ef24`, `10006f000` | Controller initialization with application target/chat ID | `src/cua.ts`, `native/Worker.swift` |
| `1000a74a8`, `1000a7658` | Active-instance inventory and locked lookup | `native/Feedback.swift`, `native/Daemon.swift` |
| `1000a53f4`, `1000a540c`, `1000a5708` | End-by-user-request path and continuation | `native/Feedback.swift`, `src/browser-host.ts`, `extension/background.ts` |
| `1000a534c` | Instance/controller deactivation | `native/Worker.swift`, `native/Capture.swift` |
| `100083dd0` | Paste continuation using a shared async serial queue | `native/Worker.swift` (different mechanism; no equivalence claim) |

The reference also has per-tab download leases and session-configuration locks in
`formatted/chrome-extension/1.26.1005.11759_0/chunks/js-kernel-host-Biytnb6r.js`
(around audit lines 14912 and 15120). These establish specific ownership and lock
boundaries; they do not imply that every operation is independent or that every
tab action is serialized. Search the retained snapshot if formatted paths change.

In this implementation, native calls use per-connection observations and owner
IDs; browser connections carry per-task IDs. `Feedback` records actual app PIDs,
all owners and browser task IDs. The menu groups instances by bundle identity,
shows their real app icons and provides **Stop using <app>**. Stop blocks the
sessions already running when selected until they end; new tasks can use the app.
Other apps remain usable. Stopping a row that represents multiple PIDs stops all
of those PIDs. Global Pause/Resume and Stop all remain separate actions.

The native worker checks the innermost active action, stops only the target's
capture streams and invalidates its observations. The browser host checks target
PID/task IDs before dispatch, closes affected connections and tells the extension
to discard their ownership. The extension rechecks after asynchronous preparation,
releases tracked held keys/buttons best-effort, restores activity feedback and
refuses stopped clients. Already dispatched operations can have an uncertain
outcome; no automatic replay occurs. Host stop polling is every 500 ms, with an
additional check before commands. This is bounded cooperative cancellation, not
an instantaneous rollback of an action already delivered to an app.

Native input primitives still share an action lock: conflicting native input is
refused with `action_busy`. Separate browser tabs can work alongside native tasks.
Two agents editing the same field/tab are not promised conflict-free results.
Clipboard use is a shared resource with restoration and serialization. The later
F-INTERVENTION increment below adds app input interruption and requery (`D05`,
`D06`); manual Stop remains a separate control.

Verification:

```sh
bun build e2e/target-stop.ts --target node --outfile build/target-stop.mjs --external playwright-core
node build/target-stop.mjs
bun e2e/setup-ui.ts live
bun run e2e:browser
bun e2e/executor.ts
```

The live targeted-Stop run `artifacts/target-stop-1792111054756/result.json`
recorded 12 steps: actual menu press, two stopped browser owners, held Shift
release, unchanged page click counts after refusal, a surviving Finder owner,
a new browser owner and preserved selected tab. The native UI run exercised
interruption of an in-flight held key, refusal by existing sessions, another app
surviving, a fresh session, end-turn cleanup, target exit and global Pause/Stop.
The menu action is asynchronous; the verifier waits for `feedback.stoppedTargets`
before asserting behavior. Result files are local evidence, not bundled assets.

## F-SETUP: permission and connection state reflected in the UI

`native/Permissions.swift` polls actual Accessibility/Screen Recording grants and
shows a staged permissions → optional Chrome → ready flow. Button availability
follows observed grants and connection state. Returning from Settings rechecks
state, and revocation returns to the required step. Chrome is optional; skipping
it does not claim a browser connection. `native/Feedback.swift` supplies the app
menu. `extension/setup.ts` and `setup.html` distinguish connecting, connected,
missing-host/disconnected and timed-out states and update on live storage changes.

The browser-host reconnect test exposed a listener-order race in
`extension/background.ts`: a missing host could disconnect before listeners were
installed, leaving a dead port and permanent Connecting state. The implementation
now writes initial UI state before opening the port and installs both listeners
synchronously before sending hello.

Verification is split deliberately: `bun e2e/setup-ui.ts preview` injects states
into the shipped native UI classes and does not prove real TCC changes;
`bun e2e/setup-ui.ts live` uses the actual signed worker and current live grants;
`bun e2e/setup-ui.ts chrome` exercises both labelled preview states and an isolated
real Chrome profile through missing host, Retry, connection, host exit and recovery.
See [SETUP-UI.md](../SETUP-UI.md) for the completed UI design and state contract.

The installed-process check also exposed a second permission layer: macOS could
leave `CGPreflightScreenCaptureAccess()` true while refusing ScreenCaptureKit with
`SCStreamErrorDomain -3801`. The correction records actual capture outcomes and
returns `screen_recording_consent_required`; setup distinguishes checking,
declined, unconfirmed and confirmed capture. It disables completion for the
unconfirmed/declined states and does not automatically retry a known refusal.
Plain `desktop_permissions` reads remain passive; metadata separates the stored
grant from `screenCapture` state and `screenRecordingUsable`. An explicit bounded
recheck takes a discarded 2×2-pixel screenshot, with audio disabled. Listing
shareable windows alone was insufficient to prove capture permission.

The corrected state flow passed 64 labelled preview assertions and the native
live suite. After the normal signed update and idle-worker restart, the installed
build `6b8e4a9fb3d5851d` passed its real consent check and fixture screenshot in
`artifacts/setup-ui-consent-2026-10-16T01-08-47-514Z/result.json`. No permission
setting or macOS prompt was accepted. The declined branch of the new UI was
covered by injected preview state; it was not re-observed live after replacement
of the old process. See [the verification record](../VERIFICATION-2026-10-16.md)
for final activation and connector checks.

## F-INTERVENTION: app-scoped input interruption and explicit recovery

`native/Intervention.swift` implements a per-PID Core Graphics event tap with a
generation token and per-owner acknowledgement. External key, pointer and scroll
events invalidate the target's snapshots and stop its current primitive. Held
keys/buttons are released. Input in another app and events from this worker are
ignored. Each owner must explicitly read state after 750 ms without target input;
an early read, automatic action refresh or another owner's read cannot authorize
its next action. Activation is guarded too. Stop/turn end/disposal release the
owner's tap; a replacement tap has a new identity, invalidating old observations.

The reference functions `1000a88b8` (register interruption) and `1000a9288` (clear
after state requery) establish the debounce-plus-requery contract. The exact
reference debounce duration/event mask were not recovered. 750 ms and the public
per-app event mask are independent implementation choices.

The signed worker's passive (`listenOnly`) tap was created but disabled because
Input Monitoring was not granted, despite Accessibility being granted. The
standard (`defaultTap`) form works under the existing Accessibility grant; its
callback always returns the original event unchanged. This follows
[Apple's documented permission distinction](https://developer.apple.com/videos/play/wwdc2019/701/).
No permission setting was changed. Unavailable or disabled taps fail closed;
metadata reports actual tap availability and source category, without key text.

Repeat with `bun run build && bun run e2e && bun e2e/intervention.ts` (the standard
suite builds the fixture). Passing evidence:
`artifacts/intervention-1792143237725/result.json`. It uses two real fixture
processes and three native owners, sends input from a separate OS process, checks
key and mouse release, stale/early/automatic/foreign-owner recovery refusal,
independent target operation, cleanup/reacquisition, and unchanged hardware
pointer/frontmost app/modifier state. These are delivered synthetic events, not
a claim that physical hardware or all macOS versions were tested.

The full native regression also passed on signed build `8d98ded7a7da1899`:
`artifacts/e2e-2026-10-16T09-32-54-493Z/result.json`. The earlier run at
`09-31-31-286Z` failed the unchanged focus-preservation assertion while external
pointer activity and a Slack-to-ChatGPT foreground switch occurred; it is retained
as failed evidence. Build, TypeScript/Biome and metadata-map validation passed.

## F-COHERENCE: one validated native state/image request

The reference `tinysky_alt/bind_mac_app.js` reads one `get_app_state` result for
`getAXStateAndScreenshot`. The independent implementation now sends one
`observe_with_screenshot` native request from both that method and `getScreenshot`.
Direct MCP clients use `desktop_observe({includeScreenshot:true, windowId?})`.

`native/Observation.swift` pins the app/window, starts its sharing indicator,
subscribes to supported accessibility notifications, and compares complete AX
trees (including text selection), window geometry and input generation before and
after a fresh ScreenCaptureKit capture. The native action lock prevents another
agent from mutating native UI during this read. Changed, truncated or failed AX
reads invalidate the observation; no partial text/image pair is emitted. The
capture result carries the actual pixel dimensions, point bounds, window ID,
capture time and a SHA-256 hash of the validated observable state. Accessibility
errors remain explicit; AppKit's generic failure for an absent optional
`AXDescription` is treated as absent metadata, not a transport failure.

This is a validated before/after read, not an atomic OS snapshot or application
suspension. Apps vary in notification support, and content not exposed through
Accessibility or unreported between-read changes cannot be ruled out. The
validation has an eight-second traversal/capture budget after stream startup;
underlying OS calls retain their own timeouts. Read-only failures may be followed
by a new observation, but no mutation is replayed.

The JavaScript facade retains the image's geometry and observed-state signature.
A failed capture, a resized window, or changed app state refuses old image
coordinates until a fresh screenshot succeeds. Text-only refresh cannot silently
reactivate an invalid image. Missing Screen Recording can still return explicit
text-only state from `getAXStateAndScreenshot`.

Repeat with `bun run build && bun e2e/coherence.ts`. The harness compiles the real
fixture and uses native Vision OCR against five saved PNGs. Signed build
`d71f8415aa793bcc` passed 39 records in
`artifacts/coherence-1792144862617/result.json`: matching AX/image text, exact
secondary-window capture, wrong-window and truncated-read refusal, changing-UI
rejection, discarded stale observation, invalid-coordinate refusal, resize and
a successful click using the new image coordinates. Early failed runs exposed
window-publication timing in the test harness and AppKit's optional-description
error; their artifacts are retained. No assertions were removed.

The same build passed the 77-record native regression in
`artifacts/e2e-2026-10-16T10-04-07-555Z/result.json` and the 17-record interruption
suite in `artifacts/intervention-1792145097016/result.json`. A preceding foreground
regression attempt was correctly interrupted by hardware/system pointer movement
in the fixture; the unchanged suite passed during a user-confirmed quiet interval.
Build and TypeScript/Biome checks passed.

## Remaining limits carried forward

- Native paired reads validate observable AX/window state as described above (`D02`); atomic capture of unexposed app content is not claimed.
- Physical hardware validation and exact reference timing/event-mask equivalence remain unverified (`D05`, `D06`); the independent interruption/requery flow is implemented above.
- Pasteboard read acknowledgement and reference UI-settling semantics remain partial (`D07`, `D08`).
- Host app approval policy, lock/unlock integration, privileged authorization plugin and optional audio remain outside the standalone scope.
- Real-profile browser checks found that a 1Password extension popup can cause Chrome to detach the debugger when it navigates to a protected extension page. The successful ordinary form fixture used `autocomplete="off"` and `data-1p-ignore`; global 1Password settings were unchanged.
- Provider/account-specific browser capabilities are advertised conditionally. Presence of the generic API does not prove account-dependent export behavior.
