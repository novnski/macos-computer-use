# Rust typed text: D2 key and foreground routes

`RM-040D2` extends the observation-pinned `mcu_rust_type_text` contract from
[D1](rust-type-text.md). It covers physical-key text, control-key transitions and foreground
leases; it does not change `mcu_rust_insert_text` or claim the production cutover. The canonical
status remains in the [migration tracker](../RUST-MIGRATION-TASKS.md).

> Gate status: **PENDING**. This records the implementation contract and required evidence, not a
> final VM pass. Fill the focused, regression and full-matrix rows below only from the parent-run
> artifact of the exact integrated commit before moving D2 into the completion ledger.

## Routes and authority

`text_route: keys` selects physical key delivery for an observed, focused, non-secure target.
`foreground: lease` requires the existing operator foreground policy and restores the user's
previous app/window on exit. `auto` keeps printable background AppKit and Chromium text on their
Accessibility/value routes; it selects keys for supported control-key or text-like targets when
the D1 route cannot express the action. An explicit Accessibility/value route does not silently
fall through to keys. A foreground lease with an explicit Accessibility/value route refuses.

The observed element may be pinned with `expected_element_id`. Focus selection prefers an eligible
focused text descendant over an earlier focused app/window/web container; a pin must still refer
to that exact focused observed row. Native preparation rechecks security, editability, target
identity and the observed window before consumption. Chromium and layout-area key paths use a
descendant-aware focus policy; an unrelated focused window or changed target never gains authority.

## AppKit physical text

- Printable Unicode text is partitioned at scalar boundaries into key events of at most 20 UTF-16
  units. Every posted key-down has a key-up, including cancellation and target-exit paths. Native
  background delivery keeps the user's app in front; it does not use the clipboard or activate the
  target.
- One-line interior Return is refused before dispatch outside a supported grid transition. A
  trailing Return may submit exactly once but is unverified when its effect cannot be read back.
  Tab may continue only after a bounded read confirms a changed, editable, non-secure focus in
  the same window. Secure, non-editable and no-target outcomes stop before the suffix; the
  no-target fixture accepts the static `focus_not_moved` or `focus_unconfirmed` reason because a
  background AX focus baseline can itself be unreadable.
- Multiline Return is a physical key; Tab remains literal text in the text view. CRLF and CR
  normalize to one LF each. Supported grid Return and a 20-cell Tab row prove the controlled
  focus-transition route. Replacement through keys retains the overwrite guard and exact
  selection proof; it never substitutes Cmd+A for a targeted selection.
- Foreground key delivery requires an authorized lease, posts while the target is active and
  restores the previous user app/window. Lease, intervention, cancellation and target liveness
  are checkpointed between steps.

## Chromium: safe background boundary

The VM fixture creates a Chrome page/window through CDP, activates **that exact target ID** once
during setup, then restores the user's app before measurement. CDP sets up and reads the fixture;
MCP performs the measured typing. Chrome remains inactive and `document.hasFocus()` is false at
the background action boundary.

Detected Chromium cannot reliably edit a background renderer by posting typed key events. An
explicit `text_route: keys` on its observed background text field therefore refuses **before
dispatch** with `text_keys_require_foreground`/`refused`: no value, caret, key or input event may
change. That refusal does not consume the observation. The same observation ID must then work
with explicit `value`, producing the exact value/caret and a trusted DOM input event with no key
events or user-focus loss. A separate default-`auto` background case confirms the value route.
With an authorized foreground lease, Chrome keys must produce trusted key and input events and
restore the prior app/window. There is no synthetic-focus workaround for background typed keys.

## Failure, readback and privacy

Pre-dispatch validation failures send nothing and leave observation authority reusable where the
contract says so. After consumption, the engine never retries through another route or replays
on cancellation, timeout, transport loss, intervention or uncertain readback. A result that cannot
confirm exact value, selection or focus has `typing.verified=false`, a static post-read reason,
`requiresObservation=true`, and no effect or successor observation. Numeric progress records
total/posted/confirmed UTF-16 units, posted segments/control keys and focus transitions; it never
contains submitted text. A target exit before dispatch is a refusal; exit after consumption is
outcome unknown. Liveness checks use OS-confirmed disappearance or explicit termination, not a
transient AppKit omission of a still-live PID.

`rust-type-text-d2` runs only in a verified test VM against its native Swift and controlled Chrome
fixtures. The suite stores exact text, fixture readback and trace in a mode-0700 private directory
with mode-0600 files. Its public result carries counts and SHA-256 digests, not text. The privacy
gate scans public output, trace and process stderr for submitted text and sizable control-delimited
segments. A failed case retains a bounded private before/after snapshot; no uncertain action is
replayed for diagnosis.

The VM runner clears only the exact verified guest checkout's generated `./artifacts` before a run
invocation; it does not erase host-side output summaries. This prevents stale fixture PIDs or
copied artifact history from contaminating a fresh verdict while preserving the per-run summary
and private evidence needed for review.

## Completion gate manifest

All entries must refer to the **same integrated product and E2E commit**. A prior failed episode,
source inspection, static check or a suite pass on another commit is not a substitute.

| Gate | Required readback | Artifact / verdict |
|---|---|---|
| Host static | `bun run build`, `bun run check`, and `bunx tsc -p eval --noEmit` if the eval dependency is installed; record any unavailable dependency explicitly. | **PENDING final integrated commit/check log** |
| Focused VM | `rust-type-text-d2` public result and private native/Chrome case evidence; verify all scenarios, focus preservation, exact progress, privacy scan and no replay. | **PENDING focused summary path, result path and count** |
| Regression VM | The parent-selected touched Rust text, key, foreground, intervention, IPC and Chromium suites on the same build; record exact suite list and failures/retries. | **PENDING regression summary path and counts** |
| Full Rust matrix | The canonical all-Rust suite set on the integrated commit, including D1 text and D2; distinguish clean run from retries or infrastructure failures. | **PENDING full-matrix summary path and counts** |
| Final handoff | Record the integrated commit SHA, verified artifact digests and any unresolved exceptions in the tracker and append-only completion ledger. | **PENDING parent verification** |

Until those cells are replaced with evidence, `RM-040D2` is **in progress**, not complete.
`RM-040D3` independently owns crash-safe app-domain substitution suspension, recovery and exact
restoration; passing D2 does not complete the parent `RM-040D` task.
