# Setup window, status menu and Chrome page

## Setup window

Opening macOS Computer Use Worker directly, choosing **Permissions and setup…** in the menu bar, or a client's
`request_permissions` shows one window with three pages. Design 2C (docs/features/interface.md) adds a step
sidebar and, above each page, a looping scene of what the permission enables; the scene runs only while
the window is visible and not occluded and holds still under Reduce Motion. Texts, buttons and the
readback below are unchanged. Accessibility and the stored Screen Recording
grant are read live. Capture readiness also uses the last real ScreenCaptureKit outcome, with a bounded
check when appropriate; opening Settings or dragging the app never counts as a grant.

| Page | Shown when | Buttons |
| --- | --- | --- |
| Step 1 · Required — Accessibility and Screen Recording | a grant is missing or capture is declined/unconfirmed | **Set Up Later** closes. **Continue** stays disabled while a required grant or capture confirmation is missing; the footer explains the current state. |
| Step 2 · Optional — your browser | after Continue, or **Set Up Browser…** | **Back**. **Continue** when a browser is connected; otherwise **Skip Browser Setup**, which is not the default button and says "Browsers stay disconnected". |
| Setup summary | both grants are present; it can initially show “Checking with macOS…” | **Done** stays disabled during the initial check and closes the window after confirmation. A declined/unconfirmed result returns to step 1. **Back** appears only when you arrived from step 2. |

Grants are read every second while the window is open and immediately when the app becomes active.
A grant turned on elsewhere shows "…is now allowed"; a grant turned off shows "Turned off in System
Settings" and returns the window to step 1 from any page, so the summary is never left on screen
without both grants.

Per-permission states:

- **Not allowed** — **Turn On…** shows the macOS prompt, opens the matching Privacy pane and a helper
  panel beside System Settings. Opening Settings or finishing a drag never counts as a grant.
- **Waiting for System Settings…** — for up to 60 s, or until you return without a grant, System
  Settings quits, or you close the helper. The helper returns to setup automatically when the grant
  appears.
- **Not turned on yet** — you came back without a grant. **Open Settings** tries again; the drag icon and
  **Show in Finder** remain for an app missing from the list.
- Screen Recording **Not active yet** — macOS applies a new Screen Recording grant after the app
  reopens, and no public API reads the switch itself. **Reopen App** quits and reopens macOS Computer Use
  Worker; it is disabled while computer use has active tasks.

### Screen Recording confirmation

macOS can keep the stored Screen Recording grant (`CGPreflightScreenCaptureAccess` stays true) while it
asks the user to confirm again ("…requesting to bypass the system private window picker…"). Until the
user answers, ScreenCaptureKit refuses capture with `userDeclined`; listing shareable content still
succeeds, so only a real capture shows the refusal.

- Every real capture (window stream for the sharing indicator, screenshot) records ScreenCaptureKit's
  answer. A refusal fails the call with `screen_recording_consent_required` and guidance for the agent.
- Setup reads that recorded answer every second without calling ScreenCaptureKit. When the window
  opens it runs one check (a 2×2-pixel display screenshot, discarded, no audio, no stream) unless a
  confirmation happened in the last minute or a refusal is already known. A known refusal is retried
  only by **Check Again** or by a real capture.
- While that check is out the row shows "Checking with macOS…" and Done/Continue stay off. A refusal
  shows "macOS is asking you to confirm. Choose Allow in its Screen Recording prompt, then check again"
  with **Check Again** and **Open Settings**. A check that times out or fails for another reason says
  macOS did not answer; it never counts as confirmation. Setup never answers the macOS prompt.

Browser states, from the most specific cause: checking, no supported browser installed, bridge not
installed (`mcu install-browser` or `bun run install:browser`), browser not open, not connected (load the
extension), connected (named from the helper's process, e.g. "Connected to Helium"), and disconnected
after having been connected. Background checks run every two seconds without disabling **Check Again**;
a requested check shows progress and "checked just now". Stale browser registry files from exited
helpers are skipped by process ID.

Supported Chromium browsers: Google Chrome (and Beta, Dev, Canary), Chromium, Microsoft Edge (and Beta,
Dev, Canary), Brave (and Beta, Nightly), Arc, Vivaldi (and Snapshot), Opera (and GX) and Helium
(`native/Browsers.swift`, `src/browsers.ts`). The row is titled with the installed ones ("Google Chrome
and Helium"). **Open Extensions** opens the extensions page of the browser the user most likely uses: a
running browser with a registered host first, then a registered one, then any installed one, each
with its own scheme (`edge://extensions`, `brave://extensions`, `arc://extensions`…). The extension has
the same ID in every Chromium browser, but each browser loads it separately: **Load unpacked** in each
browser the agent should use. `mcu install-browser` registers the native host for every installed
browser and records them in `native-hosts.json`; `browser-setup.json` keeps its older string-only shape.

## Status menu

The menu-bar icon (design 4B, docs/features/interface.md) is a template disc with the agent dart:
outlined while idle, filled with the dart cut out while active, outlined with pause bars while paused.
It never animates: a running animation makes the window server redraw the menu bar on every frame. It appears
while computer use is active or paused; Settings > General can keep it shown while idle.

The menu (design 6C) is built only while it is open or read through `feedback`:

- **Header**: "Computer Use" and the live state, then **Pause computer use** / **Resume computer use**.
  Every command is a standard menu item: Accessibility, VoiceOver and the keyboard press a view-based
  item without running its action.
- **Agents**: one row per running agent (session) with a round avatar in its cursor colour, the apps it
  uses and how long it has worked; under it, one row per app with its real icon and live action
  ("Typing… · 4 min"). Each app row's submenu has **Stop using <App>**. Rows are drawn as views because
  macOS 27 does not draw menu item images. With nothing running: "No agents are working".
- **Stop using <App>** stops that app for every task running at that moment: an in-flight action in it
  ends with `app_stopped_by_user`, later actions in it are refused until each of those tasks ends
  (`turn_ended` or client disconnect), and its window captures stop. Other apps continue, and tasks that
  start later may use the app. Browser rows also carry the browser task IDs that the browser helper uses
  to refuse only those tasks' tab commands.
- **Stopped by you** lists stopped apps while the affected tasks are still running.
- **Stop all computer use** (⌃⌥⌘.) ends every task and stays paused until **Resume computer use**.
- **Activity Timeline…**, **Settings…** (⌘,), **Apps…** (app rules), and **Permissions and setup…**,
  whose shield and tooltip show the Accessibility and Screen Recording grants read when the menu opens.
- An app that quits leaves the list. While the menu is open one 1 Hz timer keeps durations live.

`macos_feedback` (`feedback` on the native socket) returns `targets`, `stoppedTargets` and the live
`menu` for verification.

`macos_permissions` (`permissions`) keeps `screenRecording` as the raw stored grant and adds
`screenCapture` (`state`: `unknown`, `ok` or `declined`; `lastOutcome`: `ok`, `declined`, `timeout` or
`error`; `checking`, `checkedAt`, `declinedSince`, `detail`) and `screenRecordingUsable`, which is true
only when the grant is present and the last recorded capture or check succeeded. A plain read never calls
ScreenCaptureKit; `{"recheckScreenCapture": true}` on the native socket runs the bounded check first.

## Chrome page

The extension popup and options page show one specific state from the background connection: checking,
connecting, **Connected to your Mac**, macOS Computer Use isn't installed (native host missing, with install
steps), this copy isn't allowed (extension ID not accepted by the host), disconnected (reconnects
automatically), and extension restarting. **Retry connection** shows progress, cannot be pressed twice,
and reports "No answer yet" if no result arrives within 10 seconds; any connecting state is bounded the
same way.

## Checks

```sh
bun e2e/setup-ui.ts preview   # PREVIEW: injected states in the shipped classes, light and dark
bun e2e/setup-ui.ts live      # LIVE: signed build on its own socket, real grants, Accessibility presses
bun e2e/setup-ui.ts chrome    # stubbed page states, then a real extension and native host in Chrome for Testing
bun e2e/setup-ui.ts consent   # LIVE: current ScreenCaptureKit answer on a separate build (add --installed
                              # to read the installed worker without restarting it)
```

Only `preview` is a current check. It runs as the registry row `legacy-baseline-setup-ui-preview`.
`live`, `consent` and `chrome` are historical: they built and drove the Swift worker and the
Chromium extension, and their results were recorded on 16 October 2026
([verification](VERIFICATION-2026-10-16.md)). The worker sources they compiled are in Git at
`c7bb87d2ddc83566b4f98755865ab03b86f6a66c` under `native/` (tree
`0c58434bc7f3b25d940749a17371df1377caad69`). `live` and `consent` no longer build from this tree.
The Rust product's operator and setup behavior is checked by `rust-operator-state`,
`rust-operator-ui` and `rust-app`. Two recorded `live` assertions have no native counterpart yet: a
target that quits leaves the status menu, and Done closes the setup window. See the
[source inventory](rust-migration/gate-2-swift-inventory.md).

Results and screenshots are written to `artifacts/setup-ui-<mode>-<time>/`. Preview images carry a
"PREVIEW · not live" badge and only show rendering of injected states; they do not prove that a macOS
permission changed. The live suite needs Accessibility and Screen Recording already granted to the
signed worker and Accessibility for the test process; it never changes grants. It opens the setup
window, presses Done and the close button, then drives the status menu with the included fixture app:
two sessions, **Stop using** during an 8-second held key, a new session, `turn_ended`, Pause/Resume, a
quitting app and **Stop all computer use**.
