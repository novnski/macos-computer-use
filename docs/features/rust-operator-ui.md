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
