# Rust Screen Recording confirmation evidence (RM-025B)

`mcu_rust_permissions {}` reads the raw Accessibility and Screen Recording preflight and
`screenCapture`, a passive confirmation evidence record. It never calls ScreenCaptureKit,
captures pixels, requests permission, focuses a window or answers/dismisses system UI. This
probe is available in the explicit Rust migration/connected catalog; it does not change the
production Swift permission tool or setup UI.
Internal raw permission checks and engine snapshots retain the last observed confirmation
record; they do not AX-read protected UI. Only explicit permission requests, the capture gates
and the bounded first-attempt observer refresh that evidence.

## Failure contract

1. A successful capture can coexist with the delayed macOS 15 confirmation. `lastCapture:
   succeeded` reports only the SCK outcome. `userChoice` is always `unverified`, including after
   a prompt disappears. The existing screenshot `confirmation` string remains
   `capture_succeeded_system_confirmation_unverified`.
2. A protected window naming this process is visible: refuse capture with
   `screen_recording_consent_required`, no image and no automatic retry. Known unresolved evidence
   gates before target/privacy reads. First/error attempts probe fresh immediately before SCK; a
   prior successful call may reuse only its fresh terminal absence at admission. Every SCK call
   probes fresh again before pixels leave the engine, so a prompt that appears after admission
   discards that image. No element/action authority is issued for a protected prompt.
3. A protected owner or its AX subtree is unreadable, incomplete, over budget or missing its
   windows: `prompt: indeterminate`, never `absent`. If an unresolved prompt/refusal was recorded,
   capture continues to refuse until a complete passive read establishes absence. With no such
   history, indeterminate evidence establishes no consent; the next explicitly requested SCK
   operation still decides its own outcome.
4. Restart while unresolved: `RustCaptureConfirmationPending`, a boolean in the existing engine
   settings domain, survives process exit. A new process reports `recoveredPending: true` and
   preserves refusal when UI is indeterminate. No prompt text, window identity, pixels, button
   choice or localized SCK error is persisted. A complete absent read clears this marker; that
   permits a fresh explicit capture but never claims the user chose Allow.
5. A persistence failure is reported as `persistenceAvailable: false`. The current process
   retains unresolved state, but cannot promise restart recovery. An invalid marker is treated
   conservatively as pending until a complete absent read.
6. A screenshot times out/cancels or fails privacy validation after dispatch: do not retry it.
   The first-attempt observer still runs, because the dispatched SCK call could raise a prompt
   even when its image is discarded. `lastCapture: error` conveys no consent decision.
7. Button titles, editable values, secure values/children and ordinary app content never become
   evidence. The dedicated probe matches only transient static text from on-screen protected
   owners, including protected executable-name fallbacks and background-only system agents.
   Window titles are not matched or returned. It retains only the state enum and booleans.
8. The observer must not run forever: it checks at 1, 3 and 6 seconds after the first SCK attempt,
   then every 2 seconds only while unresolved, with a five-minute lifetime (plus one bounded
   read already in flight). Each AX probe has a 500 ms shared deadline, 100 ms per read,
   200 nodes per owner, depth 14, cycle detection and a 4096-character static-text cap. Explicit
   explicit status requests and every post-SCK release gate perform fresh bounded checks after the
   observer stops. A concurrent probe is `indeterminate`; it never overwrites prior evidence with
   guessed absence.
9. An on-screen protected `AXWindow`, `AXGroup` or other structural node omits its `AXChildren`
   attribute or does not support it: the traversal is incomplete, so status remains `indeterminate`,
   the persisted pending marker stays true, and still/display/recording-start gates keep refusing
   before and after a restart. Missing children are harmless only for explicitly known terminal
   roles, which the probe does not traverse. An unrelated readable tree with terminal image,
   button and secure-field nodes must still establish absence without reading their children.

`screenCapture` fields are `prompt` (`visible`, `absent`, `indeterminate`), `unresolved`,
`recoveredPending`, `lastCapture` (`not_attempted`, `succeeded`, `declined`, `error`),
`observerActive`, `persistenceAvailable`, and `userChoice` (`unverified`). A missing raw grant
remains a missing grant independently of this evidence. Permission status calls never start
the first-attempt observer.

## Central VM gate and repeatable evidence

From the integrated candidate checkout, after the central build:

```sh
"$HOME/Library/Application Support/macos-computer-use/e2e-lock.sh" bun scripts/vm-e2e.ts run mcu-macos-27 rust-capture-confirmation rust-capture rust-foundation rust-protected-target rust-blocklist
```

Exact optimized-product evidence passes confirmation in 7 seconds and still capture in 30 seconds
at `~/Library/Caches/mcu-vm/mcu-macos-27b/out/2026-10-21T12-37-40-993Z/summary.json`.
The integrated matrix at `12-08-03-854Z` independently passes confirmation in 9 seconds.

`rust-capture-confirmation` and its native AppKit prompt stand-in both require the VM flag and
the kernel hypervisor check. A signed native process named `screencaptureui` exercises the real
protected executable fallback with a harmless fixture bundle ID and no special product test
hook. Its command file changes static text, hides/shows the window or stalls a native AX getter.
It also omits or rejects the children getter on a native window/group; the receipt identifies
which structural fault the probe reached. A terminal image's children getter must remain unread.
It never raises or answers a real permission prompt or changes a privacy grant.

The suite requires a real native window capture, verifies that status still says unverified,
then shows a delayed prompt and waits for the background observer's persisted marker without
calling the status tool. It checks visible refusal, incomplete-read refusal and latency, closes
and restarts the MCP process while unresolved, checks recovered refusal for still, display and
recording start, establishes definite
absence, and requests a new capture. A further restart verifies the cleared marker, then
independently captures a display and checks that its SCK attempt updates the same evidence.
Empty display composition must leave `lastCapture: not_attempted`. A native
receipt requires zero presses/input events, zero button-title and secure-value reads, and no
activation. Canary text may not appear in status, errors, preferences or telemetry.
Each window/group missing/unsupported-children case additionally requires `indeterminate` evidence,
a retained pending marker and refusal by all three gates both before and after another restart.
These added cases require central VM execution; static checking does not establish a pass.

Artifacts: `artifacts/rust-capture-confirmation-<stamp>/result.json`, the redacted native
`first-capture.png`, `display-first-capture.png`, and a private structured trace and process receipts. The result distinguishes
stand-in coverage from real OS consent evidence and is written on failure too.

## OS limits and verification state

Static checking does not establish a native runtime pass. This change requires the central
VM suites above; no host UI, capture, permission change or full build is part of its authored
validation. Native fixture evidence does not certify a real fresh-install/monthly macOS prompt,
Allow/Deny persistence in replayd, localization differences or older OS releases.

Public APIs do not expose the selected confirmation button. A disappeared prompt can mean
Allow, Deny, dismissal, process exit or another system transition. This contract deliberately
keeps that choice unverified. On-screen owner presence and matching static text are inferred
prompt evidence: an unrelated protected prompt mentioning this process, or a hidden AX sibling
of an on-screen protected owner, can cause a conservative refusal. The probe does not use a
private AX-to-Quartz window-ID mapping. A prompt not exposed as readable static text stays indeterminate; no
private API or TCC database read is used to guess the answer. Abrupt process death may still
lose macOS's acknowledgement of a later Allow; the restart marker preserves uncertainty, not
the dead process or Apple's approval. The existing Swift keep-alive remains a separate feature.
