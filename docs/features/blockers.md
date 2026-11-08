# Blocking modal UI (`blockers`)

Agents get stuck when a sheet, alert or another process's dialog blocks the window
they are driving. macOS Computer Use reports those blockers structurally, refuses input that
would land in a blocked window, and never acts on security or permission UI.

## Failure modes (written before implementation)

Detection

1. A sheet (`AXSheet`) on one window is missed because only top-level `AXWindows`
   are read, or it is reported twice because `AXFocusedWindow` returns the sheet itself.
2. An app-modal alert or panel (`NSAlert.runModal`, `NSOpenPanel.runModal`,
   `NSApp.runModal(for:)`) is not recognised because the app does not implement
   `AXModal`, or a non-modal floating dialog is reported as blocking.
3. Classification is wrong: a titled custom modal window looks like an alert, an
   open/save panel looks like a custom window, or an alert sheet is not a sheet.
4. Out-of-process remote views (open/save panels served by
   `com.apple.appkit.xpc.openAndSavePanelService`) are invisible to the host's AX
   tree or owned by another PID in the window list, so they are missed or reported
   with the wrong owner.
5. Security, permission and Gatekeeper UI (SecurityAgent, coreautha,
   universalAccessAuthWarn, AuthorizationPromptService, UserNotificationCenter,
   CoreServicesUIAgent, XProtect, screencaptureui, System Settings sheets) is not
   modal in AX (`universalAccessAuthWarn` is a plain `AXStandardWindow` on layer 0)
   and is missed when detection relies on AX roles instead of the owning process.
6. A system dialog is reported as blocking a target it neither covers nor names, or
   one that covers the target window is not reported because z-order is ignored.
7. Message text leaks user data: file lists in open panels, text field values
   (save-panel names, passwords), web content. Text must come only from static text
   outside content containers, bounded in count and length; secure fields are
   never read.
8. Window names are unavailable without Screen Recording, AX of a system process
   times out, or the app stalls: the report must degrade (owner/bounds only, marked
   unreadable) instead of failing or hanging. Traversal is bounded by nodes,
   depth and time.
9. A blocker closes or appears between detection and use: the report is a snapshot
   and must not be cached across calls.

Read-only guarantee

10. Enumeration raises, activates, focuses or orders a window, sets AX attributes
    (for example `AXManualAccessibility`), installs input monitors on security
    processes, or captures their pixels. Only `CGWindowListCopyWindowInfo` and AX
    attribute reads are allowed; no AX actions or attribute writes on other
    processes.

Protection

11. Input is sent to a security/permission process: `macos_observe`,
    `macos_screenshot`, `macos_activate_app` and every action whose target PID
    belongs to protected system UI must fail with `security_dialog_protected`
    before any monitor, capture, cursor feedback or event is created.
12. Pointer coordinates land in a protected window that sits above the target
    window (front-to-back on-screen order, or the target window is not on screen
    at that point): refuse with `security_dialog_protected`; never post the event.
13. A configured extra protected bundle ID (`MACOS_COMPUTER_USE_EXTRA_PROTECTED_BUNDLE_IDS`)
    is ignored. It can only add protection, never remove built-in protection.
14. An action on a window blocked by an app-modal alert/panel/window, or on the
    parent window of a sheet, is silently dispatched (AX actions bypass AppKit
    modality). Refuse with `blocked_by_modal` and include the blocker list.
15. Normal actions on the blocker itself (its buttons, text fields, coordinates
    inside it) are refused by over-broad checks; actions on another, unblocked
    window of the same app are refused because a sheet is treated as app-modal.
16. Keyboard input is checked against the wrong element: the anchor is the
    focused element (or focused window); with no focus the existing
    `no_key_focus`/`no_text_focus` refusals apply.
17. A refusal consumes the observation or leaves feedback/cursor state behind:
    refusals happen before dispatch and do not consume the observation.
18. The error is only a string in the JavaScript runtime: the message itself must
    name the blocker kind, title and buttons.
19. `agentMayDismiss` is true for security, permission or Gatekeeper UI, or for a
    System Settings sheet. It is false for every protected kind.

## Contract

- `macos_blockers({ app? })` and `app.getBlockers()`; `macos_observe` with
  `includeBlockers: true` adds the same list plus `buttonElementIds` from that
  observation. A button of the observed app's own unprotected blocker that the bounded
  read did not reach (an open panel's file browser used up the read before its Cancel)
  joins the observation with a new ID, so every such button has one; buttons of other
  processes' and protected blockers never do, nor a button a protected process draws inside
  the app's own sheet. Without `app`, only on-screen system
  security/permission UI is listed.
- The report is `{target, blockers, blocked, checkedAt, windowNamesReadable, blockerScan?,
  distractions?}`; `blocked` is true when any entry blocks the target. In the Rust product the
  engine returns a passive observation of the target with its protected, Settings and foreign
  blockers; the server classifies the target's own sheets and modal windows from it (the same
  classifier `includeBlockers` uses) and never returns that observation.
- Each blocker: `kind` (`app_sheet`, `app_alert`, `app_dialog`, `app_modal_window`,
  `system_security`, `system_permission`, `system_gatekeeper`, `system_alert`,
  `other_process_modal`), `ownerBundleId`, `ownerPid`, `windowId`, `title`, `message`
  (≤ 600 characters), `buttons` (titles only, ≤ 12), `blocksTarget`,
  `agentMayDismiss`, plus `scope`, `reason`, `style`, `protected`, `bounds`,
  `parentWindowId`, `defaultButton`, `cancelButton`, `hasSecureField`, `remoteService`.
- `blocked_by_modal` errors carry `error.details.blockers`; `security_dialog_protected`
  errors name the protected owner. In the Rust engine the check runs in the live
  re-validation of every element action and in coordinate pointer preparation, before
  dispatch: it reads only the target app's windows (`AXModal`, frames, `AXSheet` children)
  within 400 ms. An element or point is refused when an app-modal window exists and it is in
  another window, or when its window carries a sheet and it is outside that sheet. Unreadable
  windows are skipped, so the gate refuses only on modality it read. The blocker list comes
  from a passive blocker read on the refusal path only. When none of a blocker's button titles
  cancels or closes it, the message adds the Escape route and, with `closeButton`, the
  `closeButtonElementId` route.
- Rust pointer preparation (coordinate and element clicks) walks the WindowServer list front
  to back down to the target window. A protected window containing the point refuses the event
  with `security_dialog_protected` and `details.owner`, or with `automation_prompt_pending`
  when that window shows the Scripts helper's Automation prompt for the target (item 12).
- Rust rows for protected processes carry only WindowServer metadata (`readable: false`, no
  message or buttons; RM-024C2B1). A protected row that shows the Automation prompt for the
  target adds `automationPrompt`; only its static text is matched. A sheet's own WindowServer
  window supplies its `windowId`.
- Rust classification (`blocker_summary.rs`) follows the legacy summary: message text and titled
  buttons come from outside content views (lists, tables, outlines, scroll and web areas), and
  text inputs are never read, so file names stay out of a blocker. A blocker scan records each
  window's and sheet's `AXDefaultButton`/`AXCancelButton` titles (`defaultButton`,
  `cancelButton`; an alert style needs a default button) and the process that draws a remote
  view (`remoteService`, for example the open and save panel service).
- A target that is System Settings (or a bundle in `MACOS_COMPUTER_USE_EXTRA_SETTINGS_BUNDLE_IDS`)
  has its sheets reported as protected `system_permission` rows, except a file chooser and its
  Go to Folder sheet, matched by shape with the legacy allow-list and the permission-wording
  veto. An element action inside the smallest protected sheet containing it is refused as
  `security_dialog_protected`. Observing or acting on a protected owner that shows the Scripts
  helper's Automation prompt is refused as `automation_prompt_pending`. `macos_blockers` also
  reports possible distractions, as `macos_observe` does.
- In Rust, when a blocker read is truncated, each blocker's `AXDefaultButton`, `AXCancelButton`
  and titled buttons outside content views are read directly. This is bounded to four blockers,
  150 reads each, depth 6 and 500 ms. Buttons missing from the read join the observation as the
  blocker's children with their own IDs. An action on such a button that the bounded
  revalidation walk does not reach is revalidated from its retained element. Every identity
  field is compared as for any row, and the modal gate uses the stored ancestors.
- Nothing here clicks, dismisses or answers system UI. Ask the user.

## Detection rules (verified on macOS 27.0.1, Apple M3 Max, two displays)

| UI | Accessibility shape observed here | Reported as |
| --- | --- | --- |
| `NSAlert.runModal` | `AXWindow`/`AXDialog`, `AXModal` 1, untitled, default + cancel button | `app_alert`, scope `app` |
| `NSAlert.beginSheetModal`, `NSWindow.beginSheet` | `AXSheet` child of its window; `AXFocusedWindow` is the sheet | `app_sheet` (style `alert` or `custom`), scope `window` |
| `NSOpenPanel.runModal` | `AXDialog`, `AXModal` 1, identifier `open-panel`; window owned by the host, some nodes owned by a per-host `openAndSavePanelService` | `app_dialog`, style `panel`, `remoteService` |
| `NSSavePanel.beginSheetModal` | `AXSheet`, identifier `save-panel` | `app_sheet`, style `panel` |
| `NSApp.runModal(for:)` titled window | `AXDialog`, `AXModal` 1, titled | `app_modal_window` |
| `universalAccessAuthWarn` TCC prompt | plain `AXStandardWindow`, layer 0, not modal | `system_permission` (by process) |
| UserNotificationCenter capture consent | `AXSystemDialog`, layer 8 | `system_permission` (permission wording) |

`AXModal` is only trusted as reported; apps that do not implement it are covered by
sheets and by the system-process table, not by guessing. A titled custom modal window
is not an alert because NSAlert windows are untitled and always have a default button.
AppKit can publish a deferred window to AX before the window server lists it, so
`windowId` can briefly be `null`.

Pointer input inside an app now goes to the frontmost of the app's windows that contain
the point (a sheet or alert above its parent). Before, the first AX window won, so a
coordinate click on a sheet's button was delivered to the blocked parent window.

`MACOS_COMPUTER_USE_EXTRA_PROTECTED_BUNDLE_IDS` (comma separated, read by the worker process)
adds bundle IDs to the protected set; it cannot remove built-in entries. The E2E uses
it to protect a stand-in dialog app instead of raising a real security prompt.
`MACOS_COMPUTER_USE_EXTRA_SETTINGS_BUNDLE_IDS` likewise adds bundle IDs whose sheets count as
System Settings sheets (permission decisions unless part of a file chooser: the chooser itself, or
its Go to Folder sheet by shape, an allow-list; docs/features/tool-loop.md, 11ab); the E2E uses it
to test the file-chooser exception without driving System Settings.

## Verification

`lockf -t 5400 -k ~/Library/Caches/macos-computer-use/e2e-suite.lock bun e2e/blockers.ts`
(`bun run e2e:blockers`) drives `dist/server.js` and this checkout's worker (staged at one
stable path by `e2e/test-worker.ts`) over the stdio transport against `e2e/BlockersFixture.swift` (`dev.novnski.macos-computer-use.fixture.blockers`)
and a guard instance (`….guard`). It checks classification, text/button bounds and
privacy (no file names, no text field values), `includeBlockers` element IDs, refusals with
`blocked_by_modal` (element and coordinate), unchanged click counters in blocked windows,
working actions on each blocker (AX press, and a coordinate click inside a sheet), a
sheet blocking only its own window, the JavaScript `getBlockers()` and string error,
`security_dialog_protected` for real system agents (observe/activate resolve only) and
for coordinates over the protected stand-in, an uncovered click still delivered, the
same window reported as `other_process_modal` by an unconfigured worker, and an
unchanged frontmost app and on-screen window order around enumeration. Screenshots are
opt-in (`MACOS_COMPUTER_USE_E2E_BLOCKER_SCREENSHOTS=1`) so the suite never starts
ScreenCaptureKit while a capture-consent prompt is pending.

The default run never activates an app: fixtures start through `launchInBackground`
(`open -g -n`) on a display without the pointer, blockers are sheets or windows ordered
front with `orderFrontRegardless` (an AX-modal stand-in covers app-scope refusal), and
nothing is activated to restore focus. It fails if `assertUserFocusKept` sees a test app
take the foreground or either fixture became active; the user's own app switches are
recorded, not failed. AppKit modal sessions
(`NSAlert.runModal`, `NSOpenPanel.runModal`, `NSApp.runModal(for:)`) and the
`macos_activate_app` refusal checks can activate an app, so they run only with
`MACOS_COMPUTER_USE_E2E_FOREGROUND=1` and are otherwise listed under `skipped` in result.json.

Not verified: real SecurityAgent, coreautha, CoreServicesUIAgent (Gatekeeper),
AuthorizationPromptService, XProtect and screencaptureui windows (never triggered on
purpose; only already-present UserNotificationCenter and universalAccessAuthWarn prompts
were classified, read-only); System Settings sheet protection; keyboard input refused
because focus is outside a blocker; sandboxed hosts whose panels might be owned by
another process; macOS 14.2–26 behaviour of `AXModal` and the agent table.
