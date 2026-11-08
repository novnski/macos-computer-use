# Rust operator UI and Activity

## Failure contract (before implementation)

- Drawn hit regions must not substitute for accessible controls. Operator commands use native
  AppKit buttons, menus and tables, with stable accessibility identifiers and keyboard actions.
- Opening System Settings never grants permission. Setup reports fresh raw grants, confirmation
  evidence and restart requirements independently. A request or restart occurs only on a user click.
- A capture confirmation with an unknown answer must not be dismissed or reported as allowed.
  Restart admission refuses active or uncertain work; reopening does not replay input.
- Closing the window releases its content. Hidden windows, closed menus and disabled notices have
  no refresh timer. A background agent request never activates an operator window.
- Activity never persists input, URLs, titles, error messages or observation geometry. Optional
  thumbnails are opt-in, window-only, redacted by the capture backend, bounded and private.
- A corrupt/symlink/unwritable store disables writes with visible readback. No retry loop is allowed.
  Clear removes thumbnails as well as metadata. Export asks for a destination and preserves errors.
- Optional notices use nonactivating worker panels, stay off by default and never ask for notification
  permission. Stop suppresses completion notices. Power assertions have generic names and release on
  Pause, Stop, task end, idle timeout and process exit.
- Settings writes preserve unknown keys, validate known values, and report actual persisted readback.
  Login status is the real SMAppService status. Reset preserves activity and unrelated defaults.
- Reduce Motion prevents travel, bobbing, ripple and fades. Cursors and shadows cannot overlay a
  covering window or survive Pause, Stop, task end, target hiding or the idle bound.
- Private UI E2E requests must fail outside the verified VM/App configuration, never activate the
  worker, never write preferences or clear/export history, and return actual native window/table
  state. Queue overflow, missing UI, cancellation and deadline expiry fail within a bounded wait.
  A delayed close event from an old window cannot close a newly opened operator window.

## Verification

Host GUI, permission prompts, native fixtures and installation are prohibited. Parent integration
owns guarded Cargo checks and sequential reusable-VM E2Es. The VM artifact must include native AX
control readback, settings relaunch readback, actual screenshots, menu command results, activity
export/privacy assertions and idle/power evidence. Source/static checks alone do not establish parity.

On 2026-11-07 the integrated run (`rust-operator-ui` as suite 37 of 132) had one `feedback`
readback right after Stop all go unanswered for 60 s; the step aborted, so only 70 checks ran.
The W2 branch passed 82/82 as the sixth suite of an eight-suite session on 2026-11-08, so the
cause is unknown. A step that times out, or a `feedback` readback still
unanswered after 8 s, now saves a `sample` of the worker's threads (`sample-*.txt`) in the run's
artifacts, so a recurrence shows what held the worker.

## Automation prompt line (failure modes written before implementation)

The Rust port of the Swift worker's `AutomationPrompt.onScreen()` and its panel line
([tool-loop](tool-loop.md), section 9; [failure modes](tool-loop-failure-modes-1.md), item 9).

1. **Reading.** Only the window owners of protected system UI and their static text are read,
   bounded to 1 s of Accessibility reads. Nothing is pressed, captured, activated or answered.
   The read never runs on the app's main thread, so a slow prompt delays the line, not the menu.
2. **Matching.** A window is a prompt when its text names "macOS Computer Use Scripts" (never
   localized). The target is the other quoted name in that text (typographic, straight, «», „“,
   「」 or ‘’ quotes); none found gives `target: null` and "an app" in the panel.
3. **Stale line.** The app reads again every 2 s while its presentation loop runs, and the menu
   shows the last read. `macos_feedback.automationPrompts` reads again when the last read is
   2 s old. A prompt that is gone disappears within 2 s.
4. **No Accessibility.** Nothing is listed; it is never an error.
5. **Several prompts.** Each is listed, at most 8; the header names the first.
6. **Priority.** Stopped and Paused keep the header; the "Waiting for you" section still lists
   the prompt.
7. **Content.** Only the target's name from the prompt's text is published, never other text.
8. **An agent that only waits.** A session whose only work is a `macos_wait` on an app has no
   activity task (tasks start with a native mutation), so the status item, and with it Pause
   and Stop, stayed hidden (`waits` case 27: `no_status_item`). An active wait now counts as
   agent work for the status item and keeps the presentation loop ticking; power assertions are
   unchanged.
